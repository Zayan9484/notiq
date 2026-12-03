# Your own free Gemini API key

NOTIQ's AI notes (and the CueNote extension's) are written by Google Gemini. The app ships **without a key**, so each
person uses their own. A free key is enough. Activity insights don't need a key at all.

## 1. Get a free key (about 2 minutes)

1. Open **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)** and sign in with a Google account.
2. Accept Google AI Studio's terms if it asks (first time only).
3. Click **Create API key**, and let it make a new project (or pick an existing Google Cloud project that has **no
   billing account** attached). Google sometimes renames these buttons; the idea stays the same.
4. Copy the key. It's a long string starting with `AIza`. Keep it private: anyone with it can use your quota.

**Why a project without billing:** the free tier then can't be charged, whatever happens. NOTIQ also only allows Gemini's
free-tier models (`gemini-3.5-flash-lite` by default, `gemini-3.8-flash` for "Better" meeting notes) and never falls
back to a paid one.

## 2. Add it to NOTIQ

1. Open NOTIQ (the home screen says *Add your Gemini key in Settings first* until you do).
2. Click **Settings** (the sliders button, top right) › **AI connection** › **Gemini API key**.
3. Paste the key and click **Save**. NOTIQ shows *A key ending in …xxxx is saved*.

The key is saved for your Windows user only, on your PC, and is never written into any notes, exports or logs. To change
it, paste a new one and Save.

## For developers: the local server and the CueNote extension

Create a file named `.env` next to `server.mjs`:

```
GEMINI_API_KEY=your-key
```

`.env` is git-ignored: **never commit it**. `npm start` reads it. The colleague test kit asks for the key the first time
it starts.

## Good to know

- **Limits:** the free tier allows a limited number of requests per minute and per day. When they run out, NOTIQ says
  *Gemini free-tier quota … is used up*, keeps the notes so far and stops until the quota resets (usually the next day).
- **Privacy:** on the free tier Google may use what is sent (meeting audio, video frames) to improve its products. For
  confidential meetings use a paid key, or one your organisation approves, and tell people that notes are being taken.
- **"Gemini rejected the API key":** the key was mistyped, deleted, or restricted. Create a new one and paste it again.
- **Delete a key** you no longer use on the same page (aistudio.google.com/apikey).
