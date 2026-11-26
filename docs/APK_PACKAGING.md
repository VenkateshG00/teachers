# Packaging an Android APK (future step)

**This is a FUTURE step. It has not been performed, and nothing in this document has
been verified.** As at 2026-11-27 there is no Cloudflare deployment, so there is no
origin to package; no signing key exists; no `assetlinks.json` file exists in this
repository; and no APK has been built or installed on any device.

Treat this document as the plan to follow when you are ready, not as a record of
anything that has happened. Expect to correct it as you go, and do correct it — the
version numbers and command spellings of the Android toolchain move faster than this
document will.

Two things to be clear about before you start:

1. **There is no Google Play publication in this project.** The APK is built,
   signed and installed privately on the school's own devices. No Play Console
   account, no developer registration fee, no store listing, no review process, and
   no public distribution. That is a deliberate scope decision, not an omission.
2. **The app already works on Android without this.** LessonWell is an installable
   PWA: a teacher can open the deployed origin in Chrome and choose "Install app" or
   "Add to Home screen" today. The APK exists for schools that want a real installed
   package to hand out, not because the web app is inadequate. Do the PWA install
   first and confirm it is satisfactory; you may find you do not need this at all.

---

## 1. What a Trusted Web Activity actually is

A Trusted Web Activity (TWA) is a thin Android app that opens your deployed origin
full-screen, with no browser address bar, using the device's own Chrome engine. It
contains no copy of the application: the code is still served from the Worker, so an
ordinary `npm run deploy` updates every installed device with no new APK.

The address bar disappears **only if** Android can verify that the app and the website
belong to the same owner. That verification is Digital Asset Links, and it is
the step that most often goes wrong — section 3.

This is why the whole system is served from **one origin**. `wrangler.jsonc` binds the
built app and `/api` to the same Worker on purpose: a TWA verifies one host, and
having the API anywhere else would mean another host to verify and cross-origin
configuration to maintain.

---

## 2. Prerequisites

| Requirement | Notes |
| --- | --- |
| A completed deployment | The origin must be live and serving the app over HTTPS. `docs/DEPLOYMENT.md` must be finished first, including its post-deploy checklist. |
| Node.js 22.12 or later | Already required by this project. |
| A JDK | Bubblewrap needs one; recent versions offer to download and manage their own JDK and Android SDK on first run. Accept that offer unless you already maintain an Android toolchain. |
| Bubblewrap CLI | Installed in section 4. |
| **An Android device** | Required for sections 7, 8 and 9. A real device, not an emulator, for the parts that matter. |
| A USB cable, or a way to copy a file to the device | For sideloading. |

---

## 3. Digital Asset Links: `/.well-known/assetlinks.json`

**This file does not exist in this repository yet, and it cannot be written until the
signing key exists**, because its contents are the signing certificate's fingerprint.
Generate the key first (section 4), then come back here.

### Where it must live

Android fetches it from exactly:

```
https://<your-worker-host>/.well-known/assetlinks.json
```

Served from the **same origin** as the app. In this project that means putting it in
the `public/` directory, from where Vite copies it into `dist/client` and the Worker's
assets binding serves it:

```
public/.well-known/assetlinks.json
```

### Its contents

One JSON array. Substitute your own package name and the **SHA-256 fingerprint of
your signing certificate** — a long colon-separated uppercase hex string that you get
from `keytool` in section 4.

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "example.school.lessonwell",
      "sha256_cert_fingerprints": [
        "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"
      ]
    }
  }
]
```

The fingerprint in this document is a placeholder. There is no real fingerprint to
publish yet, and a wrong one fails silently — Android simply shows the address bar.

### Four things that catch people out here

1. **A fingerprint, not a key.** `assetlinks.json` contains a public certificate
   fingerprint. It is not secret and is meant to be served publicly. The signing
   **key** never leaves your machine.
2. **`not_found_handling` is `single-page-application`.** A missing or misspelled path
   does not return 404 — it returns `index.html` with status 200. So a typo gives you
   an HTML page where Android expects JSON, and the only symptom is that verification
   fails. Always check the response body, not just the status.
3. **`.gitignore` already covers this.** It ignores `assetlinks-*.json` and un-ignores
   `public/.well-known/assetlinks.example.json`. Neither file exists yet. If you want
   the real file in version control — and you can, since it holds no secret — commit
   it as `public/.well-known/assetlinks.json`, which the ignore rules do not catch.
4. **It is not precached.** The service worker's precache globs cover `.js`, `.css`,
   `.html`, `.svg`, `.woff2`, `.webmanifest` and the icons, not `.json`. That is
   correct: Android fetches `assetlinks.json` over the network, not through the
   service worker.

### Verifying it is served

After deploying, from any machine:

```bash
curl -i https://<your-worker-host>/.well-known/assetlinks.json
```

You need: status 200, a JSON content type, and the array itself in the body. If you
get HTML, re-read point 2 above.

---

## 4. Generating the signing key, and backing it up

**Owner-run. Not yet performed.** Do this before writing `assetlinks.json`, because
the fingerprint comes from here.

1. Install the Bubblewrap CLI:

   ```bash
   npm install -g @bubblewrap/cli
   bubblewrap --version
   ```

2. Decide a package name you will never change. Convention is reverse-domain, and it
   must be unique only among apps installed on your devices — there is no store
   namespace to compete with. For example `example.school.lessonwell`. **It cannot be
   changed later without the APK counting as a different app**, which means
   uninstalling and reinstalling on every device.

3. Create the keystore. Keep it **outside** this repository so it can never be
   committed:

   ```bash
   mkdir -p ~/lessonwell-signing
   cd ~/lessonwell-signing

   keytool -genkeypair -v \
     -keystore android.keystore \
     -alias lessonwell \
     -keyalg RSA -keysize 4096 \
     -validity 10000
   ```

   It prompts for a keystore password, a key password and some identity fields. Use a
   long passphrase. 10000 days is about 27 years; a key that expires while the app is
   still in use is an avoidable problem.

4. Read the SHA-256 fingerprint:

   ```bash
   keytool -list -v -keystore android.keystore -alias lessonwell
   ```

   Copy the `SHA256:` line — the colon-separated hex string — into
   `assetlinks.json` (section 3), then deploy so it is actually being served:

   ```bash
   npm run deploy
   ```

### Backing up the key — read this before continuing

**If you lose this keystore or its passwords, you cannot ever update the installed
app.** Android refuses an update signed by a different key. The only way forward is a
new package name, which means uninstalling the old app from every device and
reinstalling, and every teacher re-subscribing to reminders. There is no recovery,
no reset, and nobody to appeal to.

So, before you build anything:

1. Copy `android.keystore` to **at least two places that are not this laptop** — for
   example an encrypted archive in MEGA alongside your database backups, and an
   external disk kept at the school.
2. Encrypt it before it leaves the machine, exactly as in
   `docs/BACKUP_RESTORE.md` section 3:

   ```bash
   openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -salt \
     -in android.keystore -out android.keystore.enc
   ```

3. Record the keystore password, the key password and the alias (`lessonwell`) **on
   paper**, with the package name, and keep them with the backup passphrase. All
   three are needed together; any one of them missing is the same as losing the key.
4. Verify the backup decrypts and that `keytool -list` still reads it, **now**, while
   you have a working copy to compare against:

   ```bash
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 \
     -in android.keystore.enc -out /tmp/check.keystore
   keytool -list -v -keystore /tmp/check.keystore -alias lessonwell
   rm /tmp/check.keystore
   ```

5. `.gitignore` already excludes `*.keystore`, `*.jks`, `*.key`, `*.pem` and
   `android.keystore`. Do not add an exception, and do not move the keystore into the
   project directory "temporarily".

---

## 5. Initialising the project

**Owner-run. Not yet performed.** Work in a directory outside this repository — the
generated Android project is build output, not source for this project.

```bash
mkdir -p ~/lessonwell-twa
cd ~/lessonwell-twa

bubblewrap init --manifest https://<your-worker-host>/manifest.webmanifest
```

The web manifest is served at `/manifest.webmanifest`, and `index.html` links to it,
so Bubblewrap can read the app name, the icons, the theme colour, `start_url`, `scope`
and `display: standalone` directly from the deployment. It will ask you to confirm or
supply:

| Prompt | What to give it |
| --- | --- |
| Application name / short name | From the manifest: `LessonWell`, unless you have renamed it with `VITE_APP_NAME`. |
| Package name | The one you chose in section 4, exactly. |
| Display mode | Standalone, matching the manifest. |
| Orientation | Any, matching the manifest. |
| Signing key | Point it at `~/lessonwell-signing/android.keystore` and the alias `lessonwell`. Do not let it generate a new key once you have made yours. |
| Notifications / delegation | Enable notification delegation if you want the Android app to show the morning reminders the Worker sends. |

Review the generated `twa-manifest.json` afterwards. The host and the `start_url`
must match the deployment exactly, including whether `www.` is present.

---

## 6. Building the signed APK

```bash
cd ~/lessonwell-twa
bubblewrap build
```

It prompts for the keystore and key passwords, and produces a signed
`app-release-signed.apk` (and usually an `.aab`, the Play Store bundle format — you
can ignore the `.aab` entirely, since this project does not publish to Play).

Some Bubblewrap versions offer to produce the asset links content for you, which is
less error-prone than copying the fingerprint by hand:

```bash
bubblewrap fingerprint list
bubblewrap fingerprint generateAssetLinks --output assetlinks.json
```

If those subcommands exist in your version, use them, then copy the result to
`public/.well-known/assetlinks.json` in this repository and redeploy. Check the
generated file contains the fingerprint of the key you actually signed with.

---

## 7. Installing privately on a teacher's device

**Owner-run. Requires a physical Android device. Not yet performed.**

Either over USB with `adb`:

1. On the device: Settings → About phone → tap Build number seven times to enable
   Developer options, then Developer options → enable USB debugging.
2. Connect the device and accept the debugging prompt on its screen.
3. Install:

   ```bash
   adb devices
   adb install -r app-release-signed.apk
   ```

Or by copying the file:

1. Transfer `app-release-signed.apk` to the device — USB, a cable transfer, or a
   file-sharing app. **Do not email the APK**, and do not put it anywhere publicly
   downloadable.
2. Open it in the device's Files app and allow installation from that app when
   prompted ("Install unknown apps").
3. Turn that permission back off afterwards.

Then confirm, on the device:

1. The app appears in the launcher with the LessonWell icon.
2. It opens **with no browser address bar**. If an address bar is visible, Digital
   Asset Links verification has failed — go to section 9.
3. A teacher can sign in.
4. **Today** loads, and the timetable is right.
5. Turn flight mode on and reopen the app: a downloaded lesson should still open. This
   exercises the service worker's precached app shell.
6. If notification delegation was enabled, confirm a morning reminder arrives (this
   needs the three VAPID values configured — `docs/DEPLOYMENT.md` section 6 — and the
   teacher to have switched reminders on in Settings).
7. Open an attachment, and print or export a worksheet. Both are paths that behave
   differently inside a TWA than in a desktop browser and are worth checking once.

Keep a note of which devices have the APK installed. There is no store and no update
notification, so that list is the only record you will have when a new build is
needed.

---

## 8. Updating an installed app

Most changes need no new APK at all. The TWA loads the deployed origin, so
`npm run deploy` reaches every installed device on next launch. Rebuild the APK only
when something in the Android wrapper changes — the icon, the name, the orientation,
notification delegation, or a target-SDK requirement.

When you do:

1. **Use the same keystore, alias and passwords.** A different key cannot update an
   existing installation; Android rejects it.
2. Increment the version:

   ```bash
   cd ~/lessonwell-twa
   bubblewrap update
   bubblewrap build
   ```

   `bubblewrap update` re-reads the live web manifest and raises the Android
   `versionCode`. If you edit `twa-manifest.json` by hand, the `versionCode` must
   increase every time or the install is refused as a downgrade.
3. Reinstall on each device with `adb install -r` or by opening the new file. Teachers
   keep their sign-in and their downloaded lessons, because the data lives in the web
   app's storage, not in the APK.
4. **Never change the package name** to work around an installation problem. It makes
   a second, unrelated app.

---

## 9. When verification fails (the address bar is still showing)

In order, because each step is cheaper than the next:

1. `curl -i https://<your-worker-host>/.well-known/assetlinks.json` — is it 200 with
   JSON, and not `index.html`? See section 3, point 2.
2. Does `package_name` in that file match the APK's package name exactly, character
   for character?
3. Does the fingerprint match the key you actually signed with?
   `keytool -list -v -keystore android.keystore -alias lessonwell` and compare.
   Uppercase and the colons both matter.
4. Is the host identical? `https://app.example.org` and `https://www.app.example.org`
   are different origins as far as verification is concerned.
5. Android caches the verification result. Uninstall the app, confirm the corrected
   file is being served, and install again rather than reinstalling over the top.
6. Google publishes a Digital Asset Links verification API that reports what it sees
   for an origin and package; it is worth consulting before you change anything else.

---

## 10. Which steps need the owner's Android device

None of this can be completed from a development machine alone. These steps require a
physical Android device, and until someone performs them on one, the Android package
is unverified:

1. Installing the APK (section 7).
2. Confirming the app opens **without** a browser address bar, which is the only real
   proof that Digital Asset Links verification succeeded (section 7, step 2).
3. Confirming offline launch in flight mode (section 7, step 5).
4. Confirming push reminders arrive on Android, including when the app is closed
   (section 7, step 6).
5. Attachments and printing from inside the TWA (section 7, step 7).
6. Every update install (section 8, step 3).

An emulator can tell you the APK builds and installs. It cannot honestly tell you
that notifications arrive on a teacher's real phone, that the app is usable one-handed
during a lesson, or that offline launch works after a week of not opening it. Do the
first install on the device of a teacher who will tell you plainly what is wrong with
it.

---

## 11. Deliberate non-goals

1. **No Google Play publication.** No developer account, no listing, no review, no
   store-managed signing, and no public availability. Distribution is private, by
   hand, to the school's own devices.
2. **No app bundle upload.** `bubblewrap build` may produce an `.aab`; it is unused.
3. **No iOS package.** On iPhone and iPad, teachers install the PWA from Safari with
   "Add to Home Screen". There is no equivalent of a TWA on iOS and no plan to buy an
   Apple developer account, which would cost money this project does not have.
4. **No separate Android codebase.** The TWA is a wrapper. Anything that needs real
   native Android code is out of scope, and would also break the property that
   `npm run deploy` updates every device at once.
