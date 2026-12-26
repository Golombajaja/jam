// Settings filled in at deploy time. None of these values are secret:
// they are public identifiers that every web app ships to the browser.
export const CONFIG = {
  // Firebase web app config (Project settings → Your apps → Web).
  firebase: {
    "apiKey": "AIzaSyD0RpJy4dmtI-xLC4dxprsGNXrCKwQwkNs",
    "authDomain": "jams-4db9d.firebaseapp.com",
    "databaseURL": "https://jams-4db9d-default-rtdb.europe-west1.firebasedatabase.app",
    "projectId": "jams-4db9d",
    "storageBucket": "jams-4db9d.firebasestorage.app",
    "messagingSenderId": "120530353751",
    "appId": "1:120530353751:web:54e83d0b818ec31a21ad12"
  },
  // Spotify app Client ID (developer.spotify.com/dashboard).
  spotifyClientId: "",
  // Optional: YouTube Data API v3 key, enables in-app YouTube search.
  youtubeApiKey: "AIzaSyBScctsr-lHG-z9e-2fHnqxG-XU6ez23-c",
  // Address of the TIDAL lookup (see tidal-lookup/README.md), e.g. "https://jam-tidal-lookup.<name>.workers.dev".
  // Without it, people have to type the name of a TIDAL song.
  tidalLookupUrl: "",
};
