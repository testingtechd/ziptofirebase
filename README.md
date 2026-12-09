# ZipLaunch: Firebase-hosted page + Render API

- `frontend/`  static page (Google sign-in via Firebase Authentication). Deploy to Firebase Hosting.
- `server.js`, `package.json`  API. Deploy to Render (repo root). Receives the zip + the user's Google
  token and publishes to the user's Firebase project through the Firebase Hosting REST API.

## 1. Firebase project for the website (free)
1. console.firebase.google.com > create a project.
2. Build > Authentication > Get started > Sign-in method > Google > Enable > Save.
3. Project settings > Your apps > Web (</>) > register app. Copy the config values into
   `frontend/index.html` (apiKey, authDomain, projectId, appId). `API_URL` is already set.
4. Deploy the page:
   ```
   npm install -g firebase-tools
   firebase login
   cd frontend
   firebase deploy --only hosting --project YOUR_PROJECT_ID
   ```
   If asked to create the default Hosting site, accept.

## 2. Render API
Push the repo ROOT files (server.js, package.json) to GitHub; Render redeploys.
Delete the old `public/` folder if it is still in the repo.
In Render > Environment add:
```
ALLOWED_ORIGINS=https://YOUR_PROJECT_ID.web.app,https://YOUR_PROJECT_ID.firebaseapp.com
```
(Add your custom domain too, if you use one.)

## Notes
- Users need Owner, Editor or Firebase Hosting Admin on the project they publish to.
- Google access tokens last about an hour; users sign in again after that.
- Render's free plan sleeps when idle; the page wakes it on load (up to a minute).
- Requesting the `firebase` scope is sensitive: unverified-app warning / test-user limits may apply until Google verifies the app.
