# Zip to Firebase (service account key, no Google sign-in)

Users upload a zip, a link name, and their own Firebase service account key. The site is published to
`https://<link-name>.web.app` in their project. You need no Google Cloud project, OAuth client or billing.

## Run
```
npm install
npm start      # http://localhost:3000
```
Requires Node 18+.

## How it works
1. The key (JSON) is read in memory, exchanged for a short-lived access token, and never written to disk or stored.
2. The zip is extracted safely into a temp folder (zip-slip and size checks), then deleted.
3. The server calls the Firebase Hosting REST API: create site -> create version -> upload files ->
   finalize -> release.

## What users do
Firebase console > Project settings > Service accounts > Generate new private key. The default
Firebase Admin SDK account works. A custom account needs the Firebase Hosting Admin role.
They can delete the key afterwards.

## Before going public
- Serve over HTTPS (keys travel in the upload).
- Never log request bodies.
- Tune the rate limit and size limits in server.js.
- Run on a host with Node and a writable temp folder (Render, Cloud Run, a VPS), not static hosting.
- Free Spark projects can't host certain executable file types and are limited to 36 sites each.
