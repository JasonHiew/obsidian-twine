# Twine for AI agents

Instructions for an AI agent with shell access on a headless Linux machine that has been asked to "sync my Obsidian vault with Twine". Read it all once before you start. Example messages to the user are in quotes. Adapt them, but keep their meaning.

## What Twine is

Twine syncs an Obsidian vault through an S3-compatible bucket (often Cloudflare R2) that the user owns. Everything is encrypted on each device before upload. The bucket only holds ciphertext. The user's phone and computers run the Twine plugin in Obsidian. You run `twine-cli.mjs`, the same sync engine as a Node script, so this machine becomes one more device. A note you write here reaches the user's phone directly, and the phone's edits reach you.

File modification times are preserved across devices: each bucket object stores the source file's mtime as encrypted metadata, downloads write it to the local file, and matching-content noop entries on older devices restore it retroactively. Bucket objects without mtime metadata (written before this feature or by older clients) simply fall back to the previous behavior.

Throughout this file:

```sh
TWINE="$HOME/.local/lib/twine/twine-cli.mjs"   # the CLI
VAULT="$HOME/vault"                             # the vault folder (example; ask the user if they have a preference)
CONFIG="$HOME/.config/twine/vault.json"         # the config file; never inside the vault
```

## 1. Install

1. Check Node: `node --version` must be 20 or newer. If it isn't, ask the user to install it, or install it if you're allowed to.
2. Download the CLI:
   ```sh
   mkdir -p "$(dirname "$TWINE")"
   curl -fsSL -o "$TWINE" https://github.com/JasonHiew/obsidian-twine/releases/latest/download/twine-cli.mjs
   node "$TWINE" --version
   ```
3. The vault is a plain folder. If the vault is also backed up with git, clone that repository to `$VAULT` **before** the first sync, so git and Twine start from the same files.

## 2. Get the settings from the user

You need the bucket's endpoint, bucket name, access key ID, secret access key and the Twine passphrase. **Never invent, guess or reuse credentials from anywhere else.** Only the user can give them to you.

### The usual way: a setup code

Ask:

> "To connect this machine to your vault, open Obsidian on a device that already syncs, go to Settings → Twine → **Copy setup code**, and send me the code. Twine will also show you a password of five words. **Don't send the password here.** Keep it in your password manager. You'll type it into the server yourself in the next step."

Then let the user enter the password themselves. Pick the first option that works:

1. **The user has a terminal on this machine.** Ask them to run this and paste the code and the password when asked. Nothing is echoed, and you never see either one:
   Fill in your paths and device name:
   > "Please run this in a terminal on the server, then paste the setup code and type the password when asked:
   > `node ~/.local/lib/twine/twine-cli.mjs init --vault ~/vault --config ~/.config/twine/vault.json --device-name server`"
2. **The user has a password manager CLI on this machine** (for example `pass`, `op` or `bw`) and wants you to run it. Feed the code and the password on stdin, never as arguments:
   ```sh
   { printf '%s\n' '<the setup code>'; <password manager command that prints the password>; } | node "$TWINE" init --vault "$VAULT" --config "$CONFIG" --device-name server
   ```
3. **Only if the user can't do either:** they may send the password through a **different** channel than the code. Use it once, on stdin as above (`printf '%s\n%s\n' '<code>' '<password>' | node "$TWINE" init …`). Never write it to a file, a note, memory, a log or another message. Then say:
   > "Done. Please delete both messages, the one with the setup code and the one with the password. The password only unlocks that code, so once the code is gone it's useless."

`init` writes `$CONFIG` with mode 600 and config-folder sync off. It refuses to overwrite an existing config without `--force`.

### Without a setup code

If the user's Twine is too old for setup codes or they prefer not to use one, it's safest for them to create the file themselves. Ask:

> "Please create `~/.config/twine/vault.json` on the server yourself (then run `chmod 600` on it) with these fields, copied from Settings → Twine on a device that already syncs: `endpoint`, `bucket`, `accessKeyId`, `secretAccessKey`, `passphrase`, and `"deviceName": "server"`."

If they'd rather send the values to you, ask for **one field at a time**, in this order: endpoint (`https://<account id>.r2.cloudflarestorage.com` for R2), bucket name, access key ID, secret access key, passphrase. Write them straight into `$CONFIG` with mode 600 (`umask 077` first), confirm only the field names back, and ask them to delete the messages:

```json
{
  "endpoint": "<endpoint>",
  "region": "auto",
  "bucket": "<bucket>",
  "accessKeyId": "<access key id>",
  "secretAccessKey": "<secret access key>",
  "passphrase": "<passphrase>",
  "deviceName": "server"
}
```

## 3. First run and the timer

```sh
node "$TWINE" sync --once --vault "$VAULT" --config "$CONFIG" --verbose
```

On an empty vault **the first run downloads everything**, which can take a while. It prints `synced: N downloaded`. Exit code 0 means it worked.

Then keep it running every minute with the systemd user timer from the project README ([Running on a server](https://github.com/JasonHiew/obsidian-twine#running-on-a-server), step 4), or cron if systemd user services aren't available. Tell the user what you set up:

> "Twine is syncing this machine every minute. Your notes are in `~/vault`."

## 4. Rules for working in the vault

- **Edit Markdown notes only** (`.md`). Leave attachments alone unless asked.
- **Never touch `.obsidian/`**, and never anything in hidden folders.
- **Don't rename, move or delete notes** unless the user asked for that specific change.
- **Sync before reading and after writing:** `node "$TWINE" sync --once --vault "$VAULT" --config "$CONFIG"`. If the server also runs the git backup timer, wrap it in the shared lock so it never runs during a commit: `flock -w 120 ~/.local/state/twine/vault.flock node "$TWINE" sync --once …`.
- **Keep edits small.** Change the part you were asked to change, and write the whole file at once rather than appending in many steps.
- **Conflicted copies.** When the same note changed here and on another device between syncs and Twine couldn't merge them, the bucket's version stays at the note's path and the other version is saved beside it as `Note (conflicted copy <device> <date time> <id>).md`. Never delete or merge these silently. Tell the user:
  > "Your note *Note* was edited on two devices at once, so Twine kept both versions: *Note* and *Note (conflicted copy …)*. Do you want me to merge them, or will you?"
- Deleted notes from other devices land in `$VAULT/.trash/`. Don't empty it.

## 5. Secrets

- Never print, log, commit, paste into chat, or copy elsewhere: the config file's values, the setup code, its password, the access keys or the passphrase. This includes your own notes and memory.
- Keep `$CONFIG` at mode 600 (`chmod 600 "$CONFIG"`). The CLI refuses to run if others can read it.
- Asked to show the config? Show field names only: `node -e 'console.log(Object.keys(require(process.argv[1])).join(", "))' "$CONFIG"`.
- The config file and the CLI's state file (`~/.local/state/twine/…`) live outside the vault. Never move them into it and never add them to git.
- If the vault is backed up with git, check before the first commit that `.gitignore` excludes `.obsidian/plugins/twine/data.json` (the plugin's keys on the user's other devices), and that neither `$CONFIG` nor the state file is inside the repository: `git -C "$VAULT" check-ignore -v .obsidian/plugins/twine/data.json`.

## 6. Troubleshooting

Exit codes: **0** synced, **1** error (message on stderr), **2** another run holds the lock.

| What you see | What it means | What to do or tell the user |
|---|---|---|
| `Wrong password, or the setup code was changed or cut short` (init) | Mistyped password, or the code got truncated or wrapped badly in transit. | "The setup code didn't open. Could you copy a fresh setup code and enter its password again?" |
| `passphrase doesn't match this bucket` | The config's passphrase isn't the one the other devices use. | "The passphrase on the server doesn't match your vault's. Could you send a new setup code from a device that syncs?" |
| Exit code 2, `holds the lock` | Another sync (often the timer) is running. Normal. | Wait a few seconds and run it again. A lock left by a crashed run is taken over automatically. |
| `403` with `RequestTimeTooSkewed` | The server's clock is off; the bucket rejects requests more than about 15 minutes out. | Check `timedatectl`. "The server's clock is wrong; could you turn on time sync (`sudo timedatectl set-ntp true`)?" |
| `403` with `InvalidAccessKeyId`, `SignatureDoesNotMatch` or `AccessDenied` | The access key ID or secret is wrong, revoked, or not allowed on this bucket. | "The bucket rejected the access keys. Could you check the API token in your R2 (or S3) dashboard and send a fresh setup code?" |
| `404` with `NoSuchBucket` | Wrong bucket name or endpoint. | Ask the user to check the bucket name and endpoint. |
| `fetch failed` | No network, DNS, or a firewall blocks the endpoint. | Check the connection and retry later. |
| `can be read by other users` | The config file's mode is too open. | `chmod 600 "$CONFIG"` and run again. |
| `failed: <note>` lines | Single files failed; the rest synced. | Run the sync again. If the same note keeps failing, tell the user its name. |
