# 🧵 Twine

> **This is a fork** of [EnGassa/obsidian-twine](https://github.com/EnGassa/obsidian-twine) with these additions, each off or unchanged by default unless it says otherwise:
>
> - **Config folder sync.** Settings → Twine → Config folder → *Sync config folder* also syncs `.obsidian` (plugins, their settings, themes, snippets, hotkeys). Upstream Twine never sees that folder, because Obsidian's file index leaves it out. Exclusions are glob patterns, and `workspace.json`, `workspace-mobile.json` and `community-plugins.json` are excluded by default, so each device keeps its own list of enabled plugins: a plugin added on one device arrives on the others switched off. (Obsidian drops any plugin it cannot load from that list when it saves it, so syncing it lets one device switch plugins off on the others.) Twine's own plugin folder is never synced, whatever the patterns say: its `data.json` holds the bucket keys, the passphrase and per-device sync state. Each device installs and updates Twine itself. Install this fork on **every** device before turning it on anywhere: upstream Twine would try to download the config files through the file index and fail. Turn it on first on the device whose setup should win.
> - **Notification level.** *All* (upstream), *Errors only* (no "synced N files" notices on mobile) or *None*. In every mode an error that repeats every pass (offline, bad keys) is shown once until a sync succeeds.
>
> - **Line endings are not conflicts.** When two versions of a text file differ only in CRLF vs LF, the plain-LF version is kept on both sides instead of leaving a conflicted copy.
> - **Obsidian 1.16+ mobile Native interface.** Twine works with the native iOS/Android interface: settings and modals use their own document window for clipboard actions, the sync-state line draws at the top of the active note pane below the native header (native `--native-header-inset` is 0 in the main window on iPhone), and the `Sync now` command carries the `refresh-cw` icon. On phones with Native interface, ribbon icons live in the **More options** menu; to keep **Sync now** one tap away, add it in **Settings → Interface → Navigation** or **Editor toolbar**. Notices are plain text so they render natively; the conflicted-copy notice tracks its native `containerEl`.
> - **Setup codes.** Settings → Twine → *Copy setup code* puts the bucket settings and passphrase in one encrypted code; *Paste setup code* on the new device (or `twine-cli init` on a server) fills them in. See [Moving settings to a new device](#moving-settings-to-a-new-device).
> - **Headless sync on a server.** `twine-cli.mjs` (in each release) syncs a plain folder with the same bucket from Node 20+, with no Obsidian, so a Linux server or an AI agent can read and edit the vault and changes reach every device directly. See [Running on a server](#running-on-a-server), and [docs/AGENTS.md](docs/AGENTS.md) for an AI agent running it.
>
> - **Mobile: sync on leaving, and a visible sync state.** When you switch away from Obsidian, Twine saves the open notes and starts a sync at once, instead of waiting for Obsidian's ~2 s save and the change delay. iOS and Android may still pause the app before that finishes, so a bar along the top of the screen shows where your edits are: **orange** while an edit on this device hasn't synced, **blue** while it uploads, **red** when the last sync failed; no bar means everything here is in the bucket. When uploading your edits takes more than 3 s, or a sync failed with edits left, a notice asks you to keep Obsidian open (*Keep-open notice on mobile* turns it off). On by default.
> - **Typing while a sync runs is safe.** A sync records the text it actually uploaded, and never writes over a note that was saved again while it ran (it leaves that note for the next sync), so typing on one device no longer turns that device's own earlier text into conflicted copies.
> - **Conflicted copies are announced.** When an edit made on this device clashes with another device's and can't be merged, a notice names the note and the conflicted copy, at *All* and *Errors only*. Further copies update the same notice instead of stacking new ones.
> - **Automatic sync settings** (from [EnGassa/obsidian-twine#2](https://github.com/EnGassa/obsidian-twine/pull/2) by David Petkov): turn the schedule or file-change sync off, and set the file-change delay. Left empty, the delay is 0.5 s on mobile and 1.2 s on desktop (upstream's).
>
> Install with [BRAT](https://github.com/TfTHacker/obsidian42-brat): *Add beta plugin* → `JasonHiew/obsidian-twine`. It keeps the plugin id `twine`, so existing settings carry over.

A personal, end-to-end encrypted Obsidian vault sync plugin — no server to run, no subscription.

Twine syncs your vault directly to a bucket you own (Cloudflare R2, Backblaze B2, or anything S3-compatible). There's no custom backend: the plugin talks straight to your bucket, encrypting everything client-side before it ever leaves your device. It exists as a personal alternative to Obsidian Sync's $4–8/mo subscription and to self-hosted CouchDB-based sync tools, which trade that subscription for a server you have to keep running and patched.

## Why

- **Obsidian Sync** costs money, indefinitely.
- **Self-hosted LiveSync** (CouchDB) is free, but you're now running and maintaining a server.
- **Twine**: your plugin talks directly to a cheap/free object storage bucket you already control. No server, no subscription — just cloud storage costs, which for a typical vault are effectively $0–1/month.

## How it works

- **No custom backend.** All sync, conflict resolution, and versioning logic lives in the plugin itself. It talks to your bucket over the S3 API.
- **End-to-end encrypted.** File contents, paths, and folder structure are encrypted client-side (AES-256-GCM, key derived via PBKDF2 from your passphrase) before upload. The bucket only ever sees ciphertext and opaque object keys — not even Cloudflare/Backblaze can read your notes.
- **Safe conflicts.** If two devices edit the same file before syncing, both versions survive — one stays at the canonical path, the other is saved alongside it as a `(conflicted copy ...)` file. Nothing is ever silently overwritten.
- **Responsive.** Syncs on file changes (debounced), on a foreground timer, and instantly on app open/resume — without needing a server to push changes to you.

## Setup

### 1. Create a bucket

Any S3-compatible object storage works. Cloudflare R2 is recommended — it has a generous free tier and zero egress fees.

1. Create an R2 bucket in the Cloudflare dashboard.
2. Create an R2 API token scoped to that bucket (gives you an Access Key ID + Secret Access Key).
3. Note your account's R2 endpoint: `https://<accountid>.r2.cloudflarestorage.com`.

### 2. Install the plugin

Twine is in Obsidian's Community Plugin directory — [community.obsidian.md/plugins/twine](https://community.obsidian.md/plugins/twine).

1. In Obsidian: Settings → Community plugins → Browse → search for "Twine" → Install → Enable.
2. Repeat on every device you want synced, including mobile (the Community Plugins browser works the same way on Android/iOS).

Updates from here on show up as a normal "Update available" in the Community Plugins tab — no manual rebuilding or file copying needed.

**Manual install** (only needed for a pre-release build, or if a new release hasn't propagated into the directory's search index yet — that can take up to 24 hours after publishing):

1. Download `main.js` and `manifest.json` from the [latest release](../../releases/latest).
2. Copy both files into `<YourVault>/.obsidian/plugins/twine/` (create the folder if needed).
3. In Obsidian: Settings → Community plugins → make sure Community plugins are enabled → find "Twine" and turn it on.

### 3. Configure

Open Settings → Twine and fill in:

- **Endpoint** — your bucket's S3 endpoint. You can paste Cloudflare's full bucket URL (with the bucket name in the path) directly here; it auto-splits into Endpoint + Bucket for you.
- **Region** — `auto` for R2.
- **Bucket**, **Access key ID**, **Secret access key** — from step 1.
- **Device name** — used to label conflict-copy files (e.g. "laptop", "phone").
- **Passphrase** — the encryption passphrase. **Use the same passphrase on every device.** The PBKDF2 salt itself is shared automatically via the bucket, so you only need to remember one passphrase across all your devices.

Click **Test connection** to confirm the endpoint/bucket/keys actually work before relying on them.

### 4. Back up your recovery key

Click **Export recovery key** and save the output somewhere safe (a password manager, printed copy). This is the only way to recover your data if you ever forget your passphrase — there is no server-side recovery, by design.

If you do forget your passphrase, paste the saved recovery key into **Settings → Twine → Import recovery key** on any device — sync will use it in place of the passphrase, no need to remember it.

## Mobile install

Twine being in the Community Plugin directory means mobile install works the same as desktop: Settings → Community plugins → Browse → search "Twine" → Install.

If you need to sideload instead (a pre-release build, or a fresh release that hasn't propagated to the directory's search index yet):

- **Android**: connect via USB with `adb` (`brew install android-platform-tools` on macOS), enable Developer Options + USB debugging on the phone, then `adb push manifest.json main.js /storage/emulated/0/<path-to-vault>/.obsidian/plugins/twine/`.
- **iOS**: copy the files into the vault folder via the Files app, iCloud Drive, or another file-sync method you already use to get the vault onto the device.

## Moving settings to a new device

A setup code copies everything a new device needs to join the bucket, so nothing has to be retyped:

1. On a device that already syncs: Settings → Twine → **Copy setup code**. The code goes to the clipboard, and Twine shows a password of five random words (for example `maple-orbit-quiet-lantern-bison`) once.
2. Send the code and the password **by different channels**, or keep the password in a password manager.
3. On the new device: Settings → Twine → **Paste setup code**, then paste the code and type the password. On a server: `twine-cli init` (see [Running on a server](#running-on-a-server)).
4. Delete the code from wherever you pasted it.

The code holds the endpoint, region, bucket, access keys, passphrase (or the imported recovery key, if that is what the device uses), config-sync choices and notification level. It never holds the device name, the sync state or any cache, and it never holds the password. Each device keeps its own device name, and Twine asks before replacing settings a device already has.

The code is encrypted with AES-256-GCM under a key stretched from the password with scrypt (N = 2^16, r = 8, p = 1, random salt). Twine always generates the password; there is no option to choose a short one. A wrong password, or a code changed or cut short in transit, is refused and changes nothing.

## Running on a server

> Setting this up for an AI agent? Point it at [docs/AGENTS.md](docs/AGENTS.md) (also attached to each release from 0.4.1): setup without ever seeing the secrets, rules for editing the vault, and what to tell you when something fails.

`twine-cli.mjs` is a single Node script that syncs a folder with the same bucket, with the same encryption, so a machine without Obsidian (a Linux VPS, an AI agent's box) becomes one more device. It is the plugin's own sync engine, S3 client and key derivation, so files move both ways with your phone and computer. It needs **Node 20 or newer** and nothing else.

What it syncs, like the plugin: every file outside hidden folders. Deletions from other devices move files into `<vault>/.trash/`. The config folder (`.obsidian`) is left out unless you set `"syncConfigFolder": true`, and Twine's own plugin folder never syncs.

File modification times are preserved across devices: each object carries its source file's mtime as encrypted metadata, and downloads set the local file's mtime to match, so Obsidian's "Modified time" sorting works on mobile and desktop. Existing devices repair files whose content already matches but whose mtime came from an earlier sync, a few per pass on mobile and never the note you have open. A device that can't set modification times keeps its own. Older bucket objects (and older clients) that lack mtime metadata simply keep the previous behavior.

### 1. Download

```sh
mkdir -p ~/.local/lib/twine
curl -fsSL -o ~/.local/lib/twine/twine-cli.mjs \
  https://github.com/JasonHiew/obsidian-twine/releases/latest/download/twine-cli.mjs
node ~/.local/lib/twine/twine-cli.mjs --version
```

### 2. Create the config

**With a setup code** (easiest): on a device that already syncs, Settings → Twine → *Copy setup code* (see [Moving settings to a new device](#moving-settings-to-a-new-device)), then on the server:

```sh
node ~/.local/lib/twine/twine-cli.mjs init --vault ~/vault --config ~/.config/twine/vault.json --device-name vps
```

It asks for the code and the password without echoing them, and writes the config with mode 600 and config-folder sync off. Never put the code or password on the command line, where shell history and `ps` keep them. To script it, pipe them as two lines on stdin.

**By hand:** the field names are the plugin's settings (Settings → Twine on any synced device). Use the **same passphrase** as your other devices; if a device uses an imported recovery key instead, put that in `importedRecoveryKey` and leave `passphrase` empty.

```sh
mkdir -p ~/.config/twine
umask 077
cat > ~/.config/twine/vault.json <<'EOF'
{
  "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
  "region": "auto",
  "bucket": "<bucket>",
  "accessKeyId": "<access key id>",
  "secretAccessKey": "<secret access key>",
  "passphrase": "<your Twine passphrase>",
  "deviceName": "vps"
}
EOF
chmod 600 ~/.config/twine/vault.json
```

The CLI refuses to run if the config file is readable by group or others, and it never prints the keys or the passphrase. Optional fields: `syncConfigFolder` (default `false`), `configExcludePatterns`, `configDir` (default `.obsidian`), `saltBase64` (read from the bucket when empty) and `statePath`.

The sync state (what was last synced, plus caches) is kept outside the vault, in `~/.local/state/twine/<hash of the vault path>.json` (`$XDG_STATE_HOME` is honoured), or wherever `--state <file>` points. Never copy a plugin's `data.json` to the server.

### 3. First run

```sh
node ~/.local/lib/twine/twine-cli.mjs sync --vault ~/vault --config ~/.config/twine/vault.json --verbose
```

If this server will also back the vault up to git (step 5), clone that repository into the vault folder **before** this first run (`git clone <repo url> ~/vault`), so Twine and git start from the same files.

On an empty folder **the first run downloads the whole vault**, which can take a while for a large one. Files that already exist with the same content are left alone; a file that differs is kept as a `(conflicted copy …)` beside the bucket's version, as in the plugin.

Options: `--once` (the default: one pass, then exit), `--watch <seconds>` (keep running, one pass every N seconds), `--state <file>`, `--verbose` (one line per file acted on).

Exit codes: **0** synced, **1** error (details on stderr), **2** another run holds the lock (`<state file>.lock`), so overlapping timer runs exit at once. A lock left behind by a crashed run is taken over automatically.

### 4. Run it every minute (systemd user timer)

```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/twine-sync.service <<EOF
[Unit]
Description=Twine vault sync
After=network-online.target

[Service]
Type=oneshot
# The flock is shared with the git backup in step 5, so a sync never runs mid-commit or mid-pull.
ExecStart=$(command -v flock) -n -E 2 %h/.local/state/twine/vault.flock $(command -v node) %h/.local/lib/twine/twine-cli.mjs sync --vault %h/vault --config %h/.config/twine/vault.json
# 2 = the previous run (or a backup) is still going; not a failure.
SuccessExitStatus=2
EOF
cat > ~/.config/systemd/user/twine-sync.timer <<'EOF'
[Unit]
Description=Twine vault sync every 60 seconds

[Timer]
OnBootSec=30s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now twine-sync.timer
sudo loginctl enable-linger "$USER"   # keep user timers running while you're logged out
```

Check it with `systemctl --user list-timers twine-sync.timer` and `journalctl --user -u twine-sync.service -f`.

**Or with cron** (`crontab -e`), using the full paths to `flock` and `node` (`command -v node`):

```cron
* * * * * /usr/bin/flock -n $HOME/.local/state/twine/vault.flock /usr/bin/node $HOME/.local/lib/twine/twine-cli.mjs sync --vault $HOME/vault --config $HOME/.config/twine/vault.json >> $HOME/.local/state/twine/cron.log 2>&1
*/10 * * * * PATH=/usr/local/bin:/usr/bin:/bin $HOME/.local/lib/twine/vault-git-backup.sh >> $HOME/.local/state/twine/git-backup.log 2>&1
```

(The second line only if you set up the git backup in step 5.)

**Or as a long-running process:** `twine-cli.mjs sync … --watch 60` under any supervisor; it stops cleanly on SIGINT/SIGTERM.

### 5. Optional: back the vault up to git from the server

The server can also be the vault's **only** git backup machine. It needs push access to the repository (an SSH key or a credential helper that already works for `git push` in `~/vault`), and a commit identity (`git -C ~/vault config user.name …` and `user.email …`). The script below, every 10 minutes: takes the shared lock, runs a Twine pass so it backs up what the other devices just synced, commits everything except Twine's `data.json` (which the vault's `.gitignore` should exclude too; never commit it), Twine's in-progress temp files and `.trash/`, pulls with rebase, and pushes. On a rebase conflict it aborts the rebase and pushes nothing, so you can sort it out by hand.

```sh
cat > ~/.local/lib/twine/vault-git-backup.sh <<'EOF'
#!/bin/sh
# Twine pass, then commit, pull --rebase and push the vault. Run by twine-git-backup.timer.
set -u
VAULT="$HOME/vault"
CONFIG="$HOME/.config/twine/vault.json"
mkdir -p "$HOME/.local/state/twine"
exec 9>"$HOME/.local/state/twine/vault.flock"
# Wait for a running sync to finish; give up quietly if one is stuck.
flock -w 300 9 || { echo "lock busy, skipping this backup"; exit 0; }

rc=0
node "$HOME/.local/lib/twine/twine-cli.mjs" sync --vault "$VAULT" --config "$CONFIG" || rc=$?
[ "$rc" -eq 1 ] && echo "twine sync failed; backing up what is on disk" >&2

cd "$VAULT" || exit 1
git add -A -- . ':!.obsidian/plugins/twine/data.json' ':!*.twine-*.tmp' ':!.trash' || exit 1
if ! git diff --cached --quiet; then
  git commit -q -m "vault backup: $(date -u "+%Y-%m-%d %H:%M") UTC" || exit 1
fi
if ! git pull -q --rebase --autostash; then
  git rebase --abort 2>/dev/null
  echo "git pull --rebase hit a conflict; aborted, nothing pushed" >&2
  exit 1
fi
git push -q || exit 1
EOF
chmod 700 ~/.local/lib/twine/vault-git-backup.sh

cat > ~/.config/systemd/user/twine-git-backup.service <<EOF
[Unit]
Description=Twine vault git backup
After=network-online.target

[Service]
Type=oneshot
Environment=PATH=$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.local/lib/twine/vault-git-backup.sh
EOF
cat > ~/.config/systemd/user/twine-git-backup.timer <<'EOF'
[Unit]
Description=Twine vault git backup every 10 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now twine-git-backup.timer
```

Check it with `journalctl --user -u twine-git-backup.service`. Once it runs, **turn off automatic git backups on every other device** (for example obsidian-git's auto commit, push and pull on a desktop), so only one machine runs git beside Twine: two devices pushing the same notes through both git and Twine is how conflicted copies appear.

Notes for an agent writing to the vault: write whole files (the CLI only syncs what is on disk when a pass runs), and expect a `(conflicted copy …)` file when the same note was also edited elsewhere since the last pass and Twine could not merge the two. Nothing is ever silently overwritten.

## Known limitations

- **Personal-use scope.** No billing, no multi-tenant support — it's a free tool for syncing your own vault to your own storage, not a product.
- **No in-app version history browser yet.** Enable bucket versioning (e.g. R2 object versioning) at the storage-provider level as a safety net; a plugin-side history UI is a possible future addition.
- **Mobile has no true background sync.** iOS/Android suspend or kill the app's JS when backgrounded — sync happens while the app is open/foregrounded (on open, on resume, on a timer, or via the manual "Sync now" command). Twine starts a sync the moment you leave the app, but a plugin can't keep iOS Obsidian running until it finishes. If you leave while the bar at the top is orange or blue and another device then edits the same lines, the next sync keeps that device's version in the note and yours as a `(conflicted copy …)`. Wait for the bar to go away before switching apps after an edit you care about.
- **Whole-file transfer only** — no delta/chunked sync. Fine at personal vault scale; not optimized for very large binary attachments.

## License

MIT — see [LICENSE](LICENSE).
