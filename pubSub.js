import { ObjectId } from 'mongodb';

import MongoRepository from './index.js';

import NotImplementedError from '@thzero/library_common/errors/notImplemented.js';
import Response from '@thzero/library_common/response/index.js';

class PubSubMongoRepository extends MongoRepository {
	constructor() {
		super();

		this._changeStream = null;
		// Bumped whenever the stream is replaced, so an event still in flight from an
		// old stream cannot schedule a reconnect against the new one.
		this._changeStreamGeneration = 0;
		this._restartHandle = null;
		this._restartAttempt = 0;
		this._resumeToken = null;
		this._shutdown = false;
		this._watchdogHandle = null;

		// client name -> collection options (the write concern), resolved once.
		this._pubSubOptions = new Map();

		this._restartDelayMs = 3000;
		this._restartMaxDelayMs = 60000;
		this._watchdogIntervalMs = 30000;
		// Consecutive reconnects before a failure that did not look like connectivity is
		// treated as one anyway and the shared client is recycled.
		this._restartResetAfterAttempts = 3;
		// Ceiling on a single changeStream.close(), so a wedged cursor cannot hold the
		// shutdown open. 0 or null waits for the driver however long it takes.
		this._changeStreamCloseTimeoutMs = 5000;
		// The last error the stream reported, consumed by the close and end events.
		this._lastChangeStreamError = null;
		// When the current stream opened, and how long it has to stay open before a later
		// failure counts as a fresh one rather than another turn of a flap.
		this._changeStreamOpenedAt = 0;
		this._changeStreamHealthyAfterMs = 60000;
	}

	// Opens the change stream as part of the boot's initPost sweep, the mirror of the
	// cleanup sweep that closes it. An application that registers a pub/sub repository
	// wants to be listening; it should not also have to start it by hand from a boot
	// hook, and forgetting to left pub/sub silently dead.
	async initPost() {
		if (super.initPost)
			await super.initPost();

		if (!this._autoListen())
			return;

		await this.listen(null);
	}

	// Set db.pubSubListen false for a deployment that publishes but should not also
	// consume - otherwise it pays for a change stream it never reads.
	_autoListen() {
		return this._configGetCoerced('db.pubSubListen', 'boolean') ?? true;
	}

	// A change stream is not forever: a primary stepdown, a dropped connection or a
	// client close all end it, and the driver only resumes what it considers a
	// resumable error. Anything else arrives here as 'error' or 'close' and the
	// stream stays dead - previously in silence, with pub/sub simply stopping.
	async listen(correlationId, collection) {
		// Only the public entry clears the flag; the reconnect timer goes through
		// _relisten. A reconnect already in flight when cleanup() ran would otherwise
		// clear it here, reopen the stream after the shutdown had already finished, and
		// leave a change stream that nothing is left to close - which is what held the
		// process open through its own exit.
		this._shutdown = false;
		return await this._relisten(correlationId, collection);
	}

	async _relisten(correlationId, collection) {
		try {
			return await this._openChangeStream(correlationId, collection);
		}
		catch (err) {
			if (this._scheduleReconnect(correlationId, err, 'listen', this._changeStreamGeneration))
				return Response.error('PubSubMongoRepository', 'listen', null, err, null, null, correlationId);
			return this._error('PubSubMongoRepository', 'listen', null, err, null, null, correlationId);
		}
	}

	// The name the boot's cleanup sweep looks for, so nothing has to be wired up by
	// hand: without this the reconnect timer keeps bringing the stream back while the
	// process is trying to exit.
	async cleanup(correlationId) {
		return await this.shutdown(correlationId);
	}

	// Kept as the explicit form, for a host that wants to stop pub/sub on its own
	// terms rather than at shutdown.
	async shutdown(correlationId) {
		this._shutdown = true;
		this._stopWatchdog();
		if (this._restartHandle) {
			clearTimeout(this._restartHandle);
			this._restartHandle = null;
		}
		await this._closeChangeStream();
		return this._success(correlationId);
	}

	async send(correlationId, type, params, collection) {
		const config = this._getConfigPubSub(correlationId);
		const provided = collection;
		const message = {
			_id: new ObjectId(),
			type: type,
			params: params,
			timestamp: new Date() // has to be a date for the Mongo TTL index to work
		};
		let attempt = 0;
		try {
			// The retry has to wrap the insert, and the insert has to be free to throw
			// out of here - catching inside the operation hides every connectivity error
			// from _withMongoReconnect and defeats the retry entirely.
			return await this._withMongoReconnect(correlationId, config?.clientName, config?.databaseName, async () => {
				// Re-resolve per attempt; a handle cached across a retry still points at
				// the client that was just recycled. The config is already in hand.
				const target = provided ?? await this._getCollectionPubSub(correlationId, config);

				// A single document insert is already atomic. The transaction that used to
				// wrap this never received the session, so it committed an empty
				// transaction, cost two extra round trips, and never ended the session -
				// leaking one per publish. The insert was not awaited either, so a failure
				// surfaced as an unhandled rejection and the commit raced it.
				attempt++;
				try {
					await target.insertOne({ ...message });
				}
				catch (err) {
					if ((attempt > 1) && err && (err.code === 11000))
						return this._success(correlationId);
					throw err;
				}

				return this._success(correlationId);
			});
		}
		catch (err) {
			return this._error('PubSubMongoRepository', 'send', null, err, null, null, correlationId);
		}
	}

	async _closeChangeStream() {
		if (!this._changeStream)
			return;

		const changeStream = this._changeStream;
		this._changeStream = null;
		// Closing emits 'close' of its own; retire this generation so the handler
		// cannot mistake our own teardown for a failure and reconnect over the top.
		this._changeStreamGeneration++;
		await this._closeChangeStreamInstance(changeStream);
	}

	// close() issues a killCursors on the same connection the cursor just died on, and
	// socketTimeoutMS is deliberately unset because any useful value kills change
	// streams - so a half open socket can block this indefinitely. cleanup() awaits it
	// and terminus awaits cleanup() with no deadline of its own, so an unbounded close
	// here wedges the entire shutdown. Raced against a timer for the same reason
	// _closeMongoClient is.
	async _closeChangeStreamInstance(changeStream) {
		if (!changeStream)
			return;

		// Off first: an abandoned stream must not be able to schedule a reconnect.
		// An 'error' sink has to go straight back on. The driver can still emit 'error'
		// after this, e.g. an internal resume already in flight that then fails on a
		// cleared pool, and an EventEmitter with no 'error' listener throws it as an
		// uncaught exception, which takes the whole process down.
		try {
			changeStream.removeAllListeners();
			changeStream.on('error', () => {});
		}
		catch {
		}

		const closing = Promise.resolve()
			.then(() => changeStream.close())
			.then(() => true)
			.catch(() => true);

		const timeoutMs = this._changeStreamCloseTimeoutMs;
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			await closing;
			return;
		}

		let handle = null;
		const expired = new Promise((resolve) => {
			handle = setTimeout(() => resolve(false), timeoutMs);
			if (handle.unref)
				handle.unref();
		});

		const closed = await Promise.race([ closing, expired ]);
		if (handle)
			clearTimeout(handle);
		if (closed)
			return;

		// Abandoned rather than leaked: the listeners are off and nothing references the
		// cursor, so the driver reaps it when the client closes or the socket finally fails.
		if (this._logger)
			this._logger.warn('PubSubMongoRepository', '_closeChangeStreamInstance', 'PubSub change stream did not close within the timeout; abandoning it.', { timeoutMs: timeoutMs }, null);
	}

	// The driver gives the close and end events nothing to go on, so a synthetic error
	// is all there is to log. Carry the last error the stream did report as its cause,
	// or _isMongoConnectivityError sees a bare Error and reads a dropped connection as
	// a routine close - and then declines to recycle the client it needs to.
	_changeStreamEventError(message) {
		const err = this._lastChangeStreamError;
		this._lastChangeStreamError = null;
		return err ? new Error(message, { cause: err }) : new Error(message);
	}

	async _openChangeStream(correlationId, collection) {
		await this._closeChangeStream();
		if (this._restartHandle) {
			clearTimeout(this._restartHandle);
			this._restartHandle = null;
		}
		if (this._shutdown)
			return this._success(correlationId);

		const generation = this._changeStreamGeneration;
		const config = this._getConfigPubSub(correlationId);
		const provided = collection;

		return await this._withMongoReconnect(correlationId, config?.clientName, config?.databaseName, async () => {
			// Re-resolve per attempt; a handle cached across a retry still points at the
			// client that was just recycled. The config is already in hand.
			const target = provided ?? await this._getCollectionPubSub(correlationId, config);

			// shutdown() can have run start to finish inside that await. Opening now would
			// hand back a stream the cleanup sweep has already walked past, so nothing would
			// ever close it and the process could not exit. Everything below is synchronous,
			// so this is the only point the race can land.
			if (this._shutdown || generation !== this._changeStreamGeneration)
				return this._success(correlationId);

			// Inserts only. An insert event already carries the document, so
			// fullDocument: 'updateLookup' bought nothing, and without the filter
			// every TTL expiry delete was sent to every listening instance only to
			// be dropped below for having no document.
			const options = {};
			// Resume where the last stream stopped, so nothing published during the outage
			// is lost. Without this a reconnect silently restarts from now.
			if (this._resumeToken)
				options.startAfter = this._resumeToken;

			const changeStream = target.watch([ { $match: { operationType: 'insert' } } ], options);
			this._changeStream = changeStream;

			changeStream.on('change', (next) => {
				this._resumeToken = next._id ?? changeStream.resumeToken ?? this._resumeToken;
				this._restartAttempt = 0;
				if (!next.fullDocument)
					return;
				Promise.resolve()
					.then(() => this._listen(correlationId, next.fullDocument))
					.catch((err) => this._error('PubSubMongoRepository', 'listen.onchange', null, err, null, null, correlationId));
			});

			// The server hands out a token after every batch, including empty ones, so an
			// idle stream still moves its resume point forward.
			changeStream.on('resumeTokenChanged', (token) => {
				this._resumeToken = token ?? this._resumeToken;
			});

			changeStream.on('error', (err) => {
				this._lastChangeStreamError = err;
				this._scheduleReconnect(correlationId, err, 'changeStream.error', generation);
			});

			changeStream.on('close', () => {
				this._scheduleReconnect(correlationId, this._changeStreamEventError('Mongo change stream closed.'), 'changeStream.close', generation);
			});

			changeStream.on('end', () => {
				this._scheduleReconnect(correlationId, this._changeStreamEventError('Mongo change stream ended.'), 'changeStream.end', generation);
			});

			this._startWatchdog(correlationId);

			this._changeStreamOpenedAt = Date.now();

			this._logger.info('PubSubMongoRepository', '_openChangeStream', 'PubSub change stream opened.', { resumed: !!options.startAfter }, correlationId);
			return this._success(correlationId);
		});
	}

	_isChangeStreamHistoryLost(err) {
		if (!err)
			return false;
		// ChangeStreamHistoryLost (286) / ChangeStreamFatalError (280): the resume token
		// has aged out of the oplog, so resuming from it can never succeed.
		if (err.code === 286 || err.code === 280 || err.codeName === 'ChangeStreamHistoryLost')
			return true;
		const message = String(err.message || '');
		return message.includes('resume point may no longer be in the oplog') || message.includes('Resume of change stream was not possible');
	}

	_restartDelay() {
		const exponential = this._restartDelayMs * Math.pow(2, this._restartAttempt);
		const delay = Math.min(this._restartMaxDelayMs, exponential);
		// Jitter, so a fleet of instances does not reconnect in lockstep.
		return Math.floor(delay / 2 + Math.random() * (delay / 2));
	}

	// Returns true when it logged err itself, so a caller that also reports the
	// failure knows not to log the same error a second time.
	_scheduleReconnect(correlationId, err, source, generation) {
		if (this._shutdown)
			return false;
		// An event from a stream that has already been replaced.
		if (generation !== undefined && generation !== this._changeStreamGeneration)
			return false;
		// 'error' is normally followed by 'close'; one reconnect covers both.
		if (this._restartHandle)
			return false;

		if (this._isChangeStreamHistoryLost(err)) {
			this._logger.warn('PubSubMongoRepository', source, 'PubSub resume token is no longer valid; restarting from now.', err, correlationId);
			this._resumeToken = null;
		}

		// _restartAttempt only ever reset on an incoming message, which an idle topic does
		// not have. Left that way, a stream closed on a NAT or Atlas idle timeout every few
		// minutes walks the counter up through the backoff and into the escalation below,
		// and recycles a client that was never broken. A stream that stayed up for a while
		// is a fresh failure, not a flap.
		if (this._changeStreamOpenedAt && (Date.now() - this._changeStreamOpenedAt) >= this._changeStreamHealthyAfterMs)
			this._restartAttempt = 0;
		this._changeStreamOpenedAt = 0;

		const config = this._getConfigPubSub(correlationId);
		// A bare close carries no driver error, so it classifies as non connectivity and
		// the client is never recycled. Left at that, a genuinely dead client gets
		// reopened on forever. Once the reopens stop sticking, treat it as connectivity.
		const connectivity = this._isMongoConnectivityError(err) || this._restartAttempt >= this._restartResetAfterAttempts;
		// A bare close or end with nothing behind it, on a stream that was not already
		// flapping, is the server or a NAT reaping an idle cursor. The resume token makes
		// the reopen lossless, so it is not an error and does not need a stack trace.
		// Anything carrying a driver error, or a reopen that did not stick, still is.
		const routine = !connectivity && !err?.cause && !err?.code && this._restartAttempt === 0;
		const delayMs = this._restartDelay();
		this._restartAttempt++;
		if (routine)
			this._logger.info('PubSubMongoRepository', source, `PubSub change stream closed; reopening in ${delayMs}ms.`, null, correlationId);
		else
			this._error('PubSubMongoRepository', source, `PubSub change stream lost; reconnect attempt ${this._restartAttempt} in ${delayMs}ms.`, err, null, null, correlationId);

		this._restartHandle = setTimeout(async () => {
			this._restartHandle = null;
			if (this._shutdown)
				return;
			try {
				await this._closeChangeStream();
				// Only recycle the shared client when the failure really was connectivity;
				// a routine cursor close must not tear down every other repository.
				if (connectivity && config)
					await this._resetMongoConnection(correlationId, config.clientName, config.databaseName);
				await this._relisten(correlationId);
			}
			catch (err2) {
				this._scheduleReconnect(correlationId, err2, 'changeStream.reconnect', this._changeStreamGeneration);
			}
		}, delayMs);
		if (this._restartHandle.unref)
			this._restartHandle.unref();

		return !routine;
	}

	// Covers the case the events do not: a stream that died without emitting
	// anything we were still listening for.
	_startWatchdog(correlationId) {
		if (this._watchdogHandle)
			return;

		this._watchdogHandle = setInterval(() => {
			if (this._shutdown || this._restartHandle)
				return;
			const changeStream = this._changeStream;
			if (changeStream && !changeStream.closed)
				return;
			this._scheduleReconnect(correlationId, new Error('Mongo change stream is not active.'), 'changeStream.watchdog', this._changeStreamGeneration);
		}, this._watchdogIntervalMs);
		if (this._watchdogHandle.unref)
			this._watchdogHandle.unref();
	}

	_stopWatchdog() {
		if (!this._watchdogHandle)
			return;
		clearInterval(this._watchdogHandle);
		this._watchdogHandle = null;
	}

	// Resolved from _getConfigPubSub, with the write concern applied. Override only to
	// watch a collection this cannot reach; the write concern is not something each
	// implementation should have to remember.
	// config is optional: a caller that has already resolved it passes it in, so
	// one send does not resolve it three times over.
	async _getCollectionPubSub(correlationId, config) {
		config = config ?? this._getConfigPubSub(correlationId);
		if (!config)
			throw new NotImplementedError();

		return await this._getCollectionFromConfig(correlationId, config, this._getCollectionPubSubOptions(correlationId, config));
	}

	// Majority, because a change stream only ever surfaces majority committed writes:
	// at the default w:1 a send() can report success for an insert that a later
	// election rolls back, and that message is never delivered. Override per client as
	// db.<clientName>.pubSubWriteConcern, or globally as db.pubSubWriteConcern.
	// Resolved once per client name; it used to be looked up again on every attempt.
	_getCollectionPubSubOptions(correlationId, config) {
		const clientName = (config ?? this._getConfigPubSub(correlationId) ?? {}).clientName;
		let options = this._pubSubOptions.get(clientName);
		if (options)
			return options;

		const w = (clientName ? this._configGetCoerced(`db.${clientName}.pubSubWriteConcern`, 'writeConcern') : undefined) ??
			this._configGetCoerced('db.pubSubWriteConcern', 'writeConcern') ??
			'majority';
		options = { writeConcern: { w: w } };
		this._pubSubOptions.set(clientName, options);
		return options;
	}

	// The collection config for the pub/sub collection, so the retry and the client
	// reset act on the client that actually owns it. Defaults to the collections
	// service, which is where every implementation was reaching for it anyway.
	_getConfigPubSub(correlationId) {
		if (!this._collectionsConfig || !this._collectionsConfig.getCollectionPubSub)
			return null;
		return this._collectionsConfig.getCollectionPubSub(correlationId);
	}

	async _listen(correlationId, message) {
		throw new NotImplementedError();
	}
}

export default PubSubMongoRepository;
