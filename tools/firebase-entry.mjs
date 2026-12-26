// Entry for the vendored Firebase bundle (docs/vendor/firebase.mjs). Rebuild with: npm run vendor
export { initializeApp } from 'firebase/app';
export { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously, onAuthStateChanged, connectAuthEmulator } from 'firebase/auth';
export { getDatabase, ref, child, get, set, update, remove, push, onValue, onDisconnect, runTransaction, serverTimestamp, connectDatabaseEmulator, goOffline, goOnline, query, orderByValue, endAt, limitToFirst } from 'firebase/database';
