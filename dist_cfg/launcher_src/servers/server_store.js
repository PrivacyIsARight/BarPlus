'use strict';

// Persisted user choices for the server picker, in custom_server.json in the data folder.
// electron-settings is not used because it is only pointed at the data folder once the app is
// ready, and the wizard reads these settings earlier.

const fs = require('fs');
const path = require('path');
const log = require('electron-log');

const { writePath } = require('../spring_platform');

const STORE_FILE = path.join(writePath, 'custom_server.json');

// Longest description a server list entry may have.
const NOTE_MAX = 240;

function isPlainObject(value) {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function readBooleanMap(value) {
	const result = {};
	if (isPlainObject(value)) {
		for (const [key, entry] of Object.entries(value)) {
			if (typeof entry === 'boolean') {
				result[key] = entry;
			}
		}
	}
	return result;
}

const DEFAULT_STATE = {
	version: 1,
	// Always true in files written now; an older file with false means the selection was off.
	enabled: true,
	selectedId: null,
	// BarPlus ships its own BYAR Chobby menu; do not override it with Beyond Chobby.
	beyondChobby: false,
	multi: true,
	// Log uploads and Discord status. Off unless the user turns it on.
	shareLogs: false,
	// Development logs sent to the SolarGang server. On by default; assistDevLogsMigrated marks
	// stores that were switched on once when the option was introduced.
	assistDevLogs: true,
	assistDevLogsMigrated: true,
	// Per-server "connect simultaneously" choices, keyed by id. Servers without an entry use
	// their default (see beyond_pure.defaultSimultaneous).
	simultaneous: {},
	userServers: [],
	// Ids of starred servers.
	favorites: [],
	// User-written descriptions, keyed by server id.
	notes: {},
	// First-run pointer state: launcher starts so far, and whether the checkbox has been used.
	hint: { launches: 0, dismissed: false },
};

let cache = null;

function read() {
	if (cache) {
		return cache;
	}
	try {
		const parsed = JSON.parse(fs.readFileSync(STORE_FILE).toString());
		cache = {
			version: 1,
			enabled: true,
			// The picker used to have an on/off checkbox; a selection saved while it was off
			// meant the official server.
			selectedId: parsed.enabled !== false && typeof parsed.selectedId === 'string' ? parsed.selectedId : null,
			// BarPlus uses its own packaged menu; ignore the Beyond Chobby menu override.
			beyondChobby: false,
			multi: parsed.multi !== false,
			shareLogs: parsed.shareLogs === true,
			assistDevLogs: parsed.assistDevLogsMigrated === true ? parsed.assistDevLogs !== false : true,
			assistDevLogsMigrated: true,
			simultaneous: readBooleanMap(parsed.simultaneous),
			userServers: Array.isArray(parsed.userServers) ? parsed.userServers : [],
			favorites: Array.isArray(parsed.favorites)
				? parsed.favorites.filter(id => typeof id === 'string')
				: [],
			notes: isPlainObject(parsed.notes) ? parsed.notes : {},
			hint: readHint(parsed),
		};
		if (parsed.assistDevLogsMigrated !== true) {
			write(cache);
		}
	} catch (err) {
		if (err.code !== 'ENOENT') {
			log.warn(`Failed to read ${STORE_FILE}, using defaults: ${err}`);
		}
		cache = { ...DEFAULT_STATE, simultaneous: {}, userServers: [], favorites: [], notes: {}, hint: { ...DEFAULT_STATE.hint } };
	}
	return cache;
}

// The in-memory state updates immediately; the file is written asynchronously, one write at a
// time.
let writeQueue = Promise.resolve();

function write(next) {
	const state = { ...next, enabled: true, beyondChobby: false };
	cache = state;
	const contents = JSON.stringify(state, null, 2);
	const tmpFile = `${STORE_FILE}.tmp`;

	writeQueue = writeQueue
		.then(() => fs.promises.writeFile(tmpFile, contents))
		.then(() => fs.promises.rename(tmpFile, STORE_FILE))
		.catch(async (err) => {
			// Fall back to writing in place when the rename fails.
			log.warn(`Atomic write of ${STORE_FILE} failed (${err}), writing directly.`);
			try {
				await fs.promises.writeFile(STORE_FILE, contents);
			} catch (fallbackErr) {
				log.error(`Failed to write ${STORE_FILE}: ${fallbackErr}`);
			}
		});
}

// The picker is always active; kept so callers need not know the checkbox is gone.
function isEnabled() {
	return true;
}

function isBeyondChobby() {
	return false;
}

function setBeyondChobby(value) {
	write({ ...read(), beyondChobby: false });
}

function isMulti() {
	return read().multi;
}

function setMulti(value) {
	write({ ...read(), multi: value === true });
}

function isShareLogs() {
	return read().shareLogs === true;
}

function setShareLogs(value) {
	write({ ...read(), shareLogs: value === true });
}

function isAssistDevLogs() {
	return read().assistDevLogs !== false;
}

function setAssistDevLogs(value) {
	write({ ...read(), assistDevLogs: value === true });
}

function getSimultaneous() {
	return { ...read().simultaneous };
}

function setSimultaneous(id, value) {
	const state = read();
	write({ ...state, simultaneous: { ...state.simultaneous, [id]: value === true } });
}

function getSelectedId() {
	return read().selectedId;
}

function setSelectedId(id) {
	const state = read();
	write({ ...state, selectedId: typeof id === 'string' ? id : null });
}

function getUserServers() {
	return read().userServers.slice();
}

function addUserServer(server) {
	const state = read();
	const userServers = state.userServers.filter(existing => existing.id !== server.id);
	userServers.push(server);
	write({ ...state, userServers: userServers });
}

function removeUserServer(id) {
	const state = read();
	const userServers = state.userServers.filter(existing => existing.id !== id);
	const selectedId = state.selectedId === id ? null : state.selectedId;
	write({
		...state,
		userServers: userServers,
		selectedId: selectedId,
		favorites: state.favorites.filter(favorite => favorite !== id),
		notes: withoutKey(state.notes, id),
		simultaneous: withoutKey(state.simultaneous, id),
	});
}

function withoutKey(object, key) {
	const copy = { ...object };
	delete copy[key];
	return copy;
}

function getNotes() {
	return { ...read().notes };
}

/**
 * Saves a user-written description for a server. Empty text removes it.
 */
function setNote(id, text) {
	const state = read();
	const trimmed = typeof text === 'string' ? text.trim().slice(0, NOTE_MAX) : '';
	const notes = trimmed === '' ? withoutKey(state.notes, id) : { ...state.notes, [id]: trimmed };
	write({ ...state, notes: notes });
}

function getFavorites() {
	return read().favorites.slice();
}

function setFavorite(id, favorite) {
	const state = read();
	const others = state.favorites.filter(existing => existing !== id);
	write({ ...state, favorites: favorite === true ? [...others, id] : others });
}

// The pointer shows for the first four launches unless the checkbox has been used. Stores that
// already have a selection never show it.
const HINT_LAUNCHES = 4;

function readHint(parsed) {
	if (isPlainObject(parsed.hint)) {
		return {
			launches: Number.isInteger(parsed.hint.launches) ? parsed.hint.launches : 0,
			dismissed: parsed.hint.dismissed === true,
		};
	}
	const alreadyUsed = parsed.enabled === true || typeof parsed.selectedId === 'string';
	return { launches: 0, dismissed: alreadyUsed };
}

function shouldShowHint() {
	const { launches, dismissed } = read().hint;
	return !dismissed && launches <= HINT_LAUNCHES;
}

function noteLaunch() {
	const state = read();
	write({ ...state, hint: { ...state.hint, launches: state.hint.launches + 1 } });
}

function dismissHint() {
	const state = read();
	if (!state.hint.dismissed) {
		write({ ...state, hint: { ...state.hint, dismissed: true } });
	}
}

module.exports = {
	STORE_FILE,
	isEnabled,
	isBeyondChobby,
	setBeyondChobby,
	isMulti,
	setMulti,
	isShareLogs,
	setShareLogs,
	isAssistDevLogs,
	setAssistDevLogs,
	getSimultaneous,
	setSimultaneous,
	getSelectedId,
	setSelectedId,
	getUserServers,
	addUserServer,
	removeUserServer,
	shouldShowHint,
	noteLaunch,
	dismissHint,
	getFavorites,
	setFavorite,
	getNotes,
	setNote,
	NOTE_MAX,
};
