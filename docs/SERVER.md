# OverWatch Server

How to install, use and look after an OverWatch Server. You need no programming knowledge, only to be comfortable typing a few commands.

1. [What it is and what you need](#1-what-it-is-and-what-you-need)
2. [Choose the computer](#2-choose-the-computer)
3. [Give it a fixed address and a name](#3-give-it-a-fixed-address-and-a-name)
4. [Install](#4-install)
5. [Pair your devices](#5-pair-your-devices)
6. [The network](#6-the-network)
7. [Update](#7-update)
8. [Back up, restore and move](#8-back-up-restore-and-move)
9. [Problems](#9-problems)

The examples use the name `overwatch.home.arpa` and the address `192.0.2.10`. Put your own in their place.

## 1. What it is and what you need

OverWatch Server runs on one computer in your building. iPads and other computers on the same network open it in a browser, see the same cameras and Views, and can unlock doors. The OverWatch desktop app does not need it, and does not connect to it.

You need:

- **One computer that stays on**: a Raspberry Pi 5, a Windows 11 PC or a Mac. Connect it by cable if you can, because all the video goes through it.
- **Your UniFi console**, on a network that computer can reach.
- **A Protect API key made for this server.** Create it in Protect under _Integrations_. Do not reuse the desktop app's key: the console limits how many requests each key may make, so two programs with one key slow each other down.
- **For doors, a UniFi Access API token.** Create it in Access under _Settings → General → Advanced → API Token_, with the permissions `view:space`, `edit:space` and `view:device`.

No UniFi console? The server can also show cameras that have an RTSP address. It then needs to reach those addresses instead.

## 2. Choose the computer

The server runs in Docker, a program that runs packaged software. The computer has to do two things: stay on, and start OverWatch again by itself after a power cut.

|                                    | Raspberry Pi 5                                           | Windows 11                                                 | Mac                                                                            |
| ---------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| What runs OverWatch                | Docker Engine                                            | Docker Desktop                                             | Docker Desktop                                                                 |
| When it starts                     | When the computer starts, with nobody signed in          | Only after someone signs in to Windows                     | Only after someone signs in to the Mac                                         |
| Sign in by itself                  | Not needed                                               | Turn on automatic sign-in, e.g. with Microsoft's [Autologon](https://learn.microsoft.com/en-us/sysinternals/downloads/autologon) | _System Settings → Users & Groups → Automatically log in as_. Not possible while FileVault is on |
| Start Docker                       | By itself                                                | Docker Desktop: _Settings → General → Start Docker Desktop when you sign in to your computer_ | The same as Windows                                          |
| Never sleep                        | Does not sleep by default                                | In Windows' power settings, set sleep to _Never_; on a laptop, also for closing the lid | Desktop Mac: _System Settings → Energy → Prevent automatic sleeping when the display is off_ |
| Turn on when the power comes back  | Starts when it gets power                                | A setting in the PC's BIOS, often called _Restore on AC power loss_ | Desktop Mac: _System Settings → Energy_, start up after a power failure |

- **The simplest to leave alone** is a computer that needs nobody to sign in. That is what the Raspberry Pi's column shows.
- A Windows PC or a Mac works too if it stays in one place and you set up every row of the table.
- **Automatic sign-in** lets anyone who can touch the computer use it. Keep it in a locked room, or lock the screen after it has started. Turning off FileVault also means that someone who takes the Mac can read its disk.
- Docker Desktop has [its own licence](https://docs.docker.com/subscription/desktop-license/). It is free for personal use and for small organisations; check that yours is one.

When everything works, **test it**: pull the plug, put it back, touch nothing, and see whether OverWatch opens on an iPad a few minutes later.

## 3. Give it a fixed address and a name

Do this before you install, because changing it later can mean extra work on every device.

1. **Fixed address.** In UniFi Network, open the server computer in the list of clients and give it a fixed IP address (also called a DHCP reservation).
2. **Name.** In UniFi Network's settings, find the local DNS records and add a **Host (A)** record: the name `overwatch.home.arpa`, pointing to the fixed address. Menu names differ between versions; look for _DNS_ under _Policy Table_, _Policy Engine_ or _Routing_. The name works on devices that use the UniFi gateway for DNS, which is normal unless you changed it.
3. **`OVERWATCH_HOSTS`.** This setting lists every name and address devices may use, with commas between them and the main one first. You enter it in step 4:

   ```
   OVERWATCH_HOSTS=overwatch.home.arpa,192.0.2.10
   ```

The server refuses to work under any other name or address. Listing the address as well gives you a way in when the name does not work.

**Always open OverWatch by the main name.** To a browser, the name and the address are two different sites, so a device paired at one is not paired at the other.

### Changing `OVERWATCH_HOSTS` later

The server makes its own certificate, limited to the names and addresses in this list. Each device trusts that certificate once. Some changes force the server to make a new one, and then **every device must install and trust it again**, as in step 5:

| Change                                                             | Trust again on every device? |
| ------------------------------------------------------------------ | ---------------------------- |
| Add a name or address that the certificate does not cover          | **Yes**                      |
| Replace an address with another one                                | **Yes**                      |
| Remove a name or address                                           | No                           |
| Change the order                                                   | No                           |
| Add a longer form of a listed name, e.g. `hall.overwatch.home.arpa` | No                           |
| Change `OVERWATCH_HTTPS_PORT`                                      | No                           |

The certificate lasts 10 years, so apart from these changes it stays the same.

Pairings and Views are kept in every case, but a device that opens OverWatch under a different name has to be paired there.

So list the name and the fixed address from the start, and keep that address reserved. If you already know another name or address you will use, list it now too.

## 4. Install

### Install Docker

**Raspberry Pi 5.** Use the 64-bit Raspberry Pi OS. In a terminal:

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
sudo usermod -aG docker $USER
```

The last line lets you run Docker without `sudo`; it also gives your user full control of the computer. Restart the Pi afterwards. Docker recommends this script for simple setups only; the longer way is [Docker's steps for Debian](https://docs.docker.com/engine/install/debian/), which are also the ones for 64-bit Raspberry Pi OS.

**Windows 11.** Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), with WSL 2 when it asks. Open it once and wait until it says the engine is running.

**Mac.** Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/) for your Mac's chip and open it once. Then:

- In Docker Desktop, open _Settings → Advanced_ and turn on **Allow privileged port forwarding to external machines**, if it is there. Without it, only the Mac itself can open OverWatch.
- When macOS asks whether Docker may find devices on your local network, allow it. The setting is in _System Settings → Privacy & Security → Local Network_. Without it, the server cannot reach the console.

### Get the files and make the key

Make a folder for OverWatch and keep it: every later command is run in it.

**Raspberry Pi and Mac**, in a terminal:

```bash
mkdir ~/overwatch && cd ~/overwatch
curl -fLO https://github.com/jlukerdev/overwatch/releases/latest/download/compose.yml
curl -fLO https://github.com/jlukerdev/overwatch/releases/latest/download/env.example
cp env.example .env
(umask 077; set -C; head -c 32 /dev/urandom | base64 > overwatch_key)
```

**Windows**, in PowerShell:

```powershell
mkdir ~/overwatch; cd ~/overwatch
curl.exe -fLO https://github.com/jlukerdev/overwatch/releases/latest/download/compose.yml
curl.exe -fLO https://github.com/jlukerdev/overwatch/releases/latest/download/env.example
Copy-Item env.example .env
$b = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); New-Item overwatch_key -ItemType File -Value ([Convert]::ToBase64String($b))
```

The last line makes `overwatch_key`, the key that encrypts your API key, token and certificates.

- **Keep a copy of `overwatch_key`** somewhere else, such as a password manager. It is one line of text. Without it, the saved API key, token and certificates cannot be read again.
- **On a Raspberry Pi**, run `id -u`. If it prints anything other than `1000`, also run `sudo chown 1000 overwatch_key`, so that the server can read the key.

Now open `.env` in a text editor (`nano .env`, or `notepad .env` on Windows) and set `OVERWATCH_HOSTS` to your own name and address. If port 443 is already used on this computer, also set `OVERWATCH_HTTPS_PORT`, e.g. to `8443`; the address is then `https://overwatch.home.arpa:8443`.

### Start it

```
docker compose up -d
docker compose logs
```

The log ends like this:

```
[tls] certificate for devices to trust: /ca.crt, SHA-256 fingerprint F4:09:C9:…
[app] ready at https://overwatch.home.arpa, https://192.0.2.10 (listening on 8443)

To pair the first device, open https://overwatch.home.arpa on it and enter this setup code:

    ABCD-EFGH
```

Copy the whole fingerprint somewhere; you compare it in step 5. `listening on 8443` is inside Docker and nothing to act on.

**The setup code works once, for 10 minutes.** For a new one:

```
docker compose exec overwatch node /app/server/index.js setup-code
```

## 5. Pair your devices

A device is paired once with a code. There are no user names or passwords, so pairing is what protects your cameras and doors.

### The first device

Use a computer for this one, because you will be typing the API key.

1. Trust the certificate: see [Computers and Android](#computers-and-android) below.
2. Open `https://overwatch.home.arpa`.
3. Enter the setup code and a name for the device, and press **Pair**. This device is now an **Editor**.

### Connect the console

On that device, open Settings (the gear at the top right). On the **Camera system** tab:

1. Enter the **Console address**. Use its IP address: names ending in `.local` do not work inside Docker.
2. Enter the **Protect Integration API key**. For doors, tick **Enable UniFi Access** and enter the **Access API token**. Press **Save console**.
3. Under **Certificate**, press **Check certificate**, then **Trust this certificate**. With Access on, do it for both. OverWatch then shows them as accepted.
4. Press **Connect**, then create your first View.

If you already use the desktop app, the **Import** tab can add its Views from its `config.json`.

### An iPad

**First decide how this iPad will open OverWatch: Chrome, Safari, or an app icon on the Home Screen.** Each one counts as a separate device with its own pairing and its own personal Views. The Home Screen icon is the best choice for an iPad on a wall, because it has no browser toolbar.

**Install and trust the certificate.** Do this in **Safari**, whichever one you chose:

1. In Safari, open `https://overwatch.home.arpa/ca.crt`. Safari warns that the connection is not private. Here that is expected: choose **Show Details**, then **visit this website**.
2. Allow the download of the profile, then open the **Settings** app and tap **Profile Downloaded**. Do it soon: iPadOS deletes a profile that is not installed within 8 minutes.
3. Before you install it, check that it is yours. It is named _OverWatch Server CA (overwatch.home.arpa)_. Tap **More Details**, then the certificate, and compare its **SHA-256** fingerprint with the one in the server's log. If they differ, stop and do not install it.
4. Tap **Install** and follow the steps.
5. Go to **Settings → General → About → Certificate Trust Settings** and turn on the switch for _OverWatch Server CA_. Without this step the iPad still does not trust it.

To see the fingerprint in the log again, run `docker compose restart` and then `docker compose logs`.

**Pair it:**

1. For a Home Screen icon: in Safari, open `https://overwatch.home.arpa`, tap the share button, then **Add to Home Screen**. Close Safari and open OverWatch from the new icon. Otherwise, open the address in Chrome or Safari.
2. On an Editor device, open Settings, then the **Devices** tab. Press **Pair a device**, choose a role and press **Create code**. The code works once, for 10 minutes.
3. On the iPad, enter the code and a name you will recognise later, such as "Kitchen iPad", and press **Pair**.

### Which role?

|                                                                  | View-only | Editor |
| ---------------------------------------------------------------- | --------- | ------ |
| Watch cameras, use everyone's (global) Views                     | Yes       | Yes    |
| Make personal Views, seen only on that device                    | Yes       | Yes    |
| **All door controls**: unlock, lock, lockdown and evacuation     | **Yes**   | Yes    |
| Change global Views, cameras and settings; pair other devices    | No        | Yes    |

**View-only does not mean "no doors".** Pair a device only if everyone who can pick it up may open your doors, and give it a passcode.

Pair a second Editor, so that losing one device does not lock you out of Settings. If that does happen, print a new setup code as in step 4.

### A lost iPad

**Unpair it at once.** On an Editor device: _Settings → Devices_, press **Manage** next to its name, then **Unpair**. Its video stops and its doors no longer work, straight away. Its personal Views are kept: **Pair again** gives them to it, or to its replacement. **Delete** removes them too.

If somebody cleared an iPad's website data, it asks for a code again. Use **Pair again** there too, not **Pair a device**, and it keeps its Views.

### Computers and Android

Open `https://overwatch.home.arpa/ca.crt` and go past the browser's warning. This downloads `ca.crt`. Check it in the folder it was saved to; the result must be the log's fingerprint, without the colons:

- **Mac:** `shasum -a 256 ca.crt`
- **Windows:** `Get-FileHash ca.crt`

Then trust it:

- **Mac:** open `ca.crt`, which adds it to Keychain Access. Double-click _OverWatch Server CA_ there, open **Trust** and choose **Always Trust**.
- **Windows:** double-click `ca.crt`, choose **Install Certificate → Current User → Place all certificates in the following store**, and browse to **Trusted Root Certification Authorities**.
- **Android:** in the Settings app, search for "CA certificate" and install the file from there. OverWatch is not tested on Android.

Close the browser completely and open it again. OverWatch is made for Chrome and Edge on a computer.

## 6. The network

| From                 | To                | Port      | For                         |
| -------------------- | ----------------- | --------- | --------------------------- |
| The server           | The UniFi console | TCP 443   | Protect                     |
| The server           | The UniFi console | TCP 7441  | Video                       |
| The server           | The UniFi console | TCP 12445 | UniFi Access, only for doors |
| iPads and computers  | The server        | TCP 443   | Everything                  |

- Cameras added by their RTSP address: the server must reach each camera at the port in its address, usually 554.
- iPads need to reach only the server, not the console. If you changed `OVERWATCH_HTTPS_PORT`, they need that port instead of 443.
- If your networks are separated (VLANs), allow exactly these connections.
- **Guest Wi-Fi must not reach the server.** Check it: join the guest network and open the server's address. Nothing should load.
- **Never forward a port from the internet to the server.** It controls doors, and it is made for your own network only.

## 7. Update

**Make a backup first** (step 8). Then, in the OverWatch folder:

```
docker compose pull
docker compose up -d
```

Settings, Views, pairings and the certificate are kept. Video stops for a moment, and open pages reconnect by themselves. OverWatch never updates by itself. If a release's notes say that `compose.yml` has changed, download it again first; your `.env` and key stay as they are.

**Stay on one version.** By default you get the newest version 2. To choose one yourself, add this line to `.env`, then run the two commands above:

```
OVERWATCH_IMAGE=ghcr.io/jlukerdev/overwatch-server:2.0.0
```

**Go back to an older version.** An older version cannot always read data that a newer one has saved. If it can tell, it refuses to start and changes nothing. After a smaller change it may start, but with some settings missing. So go back in this order:

1. Set `OVERWATCH_IMAGE` in `.env` to the older version.
2. Restore the backup you made before the update, as in step 8.

Anything changed since that backup is lost.

## 8. Back up, restore and move

A backup has two parts. Keep them in **different places**, because together they give away your API key and token:

- **The key**, `overwatch_key`. It never changes, so one copy is enough.
- **The data**: Views, settings, paired devices, certificates and logs. The API key, token, stream addresses and certificate keys in it are encrypted. The rest, such as camera names, is not, so keep the file private.

Also keep a copy of `.env`.

### Back up

In the OverWatch folder, one line at a time. OverWatch is off while you do it:

```
docker compose stop
docker compose run --rm --no-deps -v "${PWD}:/backup" --entrypoint tar overwatch -czf /backup/overwatch-data.tar.gz -C /data .
docker compose start
```

The lines are the same on every computer. Do not forget the last one: after a `stop`, OverWatch stays off, even when the computer restarts.

This makes `overwatch-data.tar.gz`, and replaces an older one. Check that you can read it with `tar -tzf overwatch-data.tar.gz`; the list should include `./devices.json` and `./tls/ca.crt`. Then copy it to another computer.

On a Raspberry Pi or a Mac, also run `chmod 600 overwatch-data.tar.gz`, so that other users of the computer cannot read it.

**On Linux, if `id -u` does not print `1000`**, the middle line says _Permission denied_. Use this one instead:

```bash
docker compose run --rm --no-deps -T --entrypoint tar overwatch -cz -C /data . > overwatch-data.tar.gz
```

### Restore

The folder must hold `compose.yml`, `.env`, the **same** `overwatch_key` and `overwatch-data.tar.gz`.

**The first line deletes the data the server has now**, so check the backup first. On a new computer there is nothing to delete, and it does no harm.

```
docker compose down -v
docker compose run --rm --no-deps -v "${PWD}:/backup" --entrypoint tar overwatch -xzf /backup/overwatch-data.tar.gz -C /data
docker compose up -d
```

On Linux where `id -u` does not print `1000`, the middle line is:

```bash
docker compose run --rm --no-deps -T --entrypoint tar overwatch -xz -C /data < overwatch-data.tar.gz
```

Devices that were paired at the time of the backup work again without a new code, and trust the certificate as before.

**A restore also brings back devices you unpaired since the backup.** Open _Settings → Devices_ afterwards and unpair any lost device again.

### Move to another computer

1. On the old computer, make a backup, but do not run `docker compose start` at the end. Only one of the two may run.
2. On the new computer, install Docker (step 4) and make the folder.
3. Copy `compose.yml`, `.env`, `overwatch_key` and `overwatch-data.tar.gz` into it. On a Raspberry Pi or other Linux computer, run `chmod 600 overwatch_key`, and if `id -u` does not print `1000`, also `sudo chown 1000 overwatch_key`.
4. Give the new computer **the same fixed address** as the old one had, in UniFi Network. Nothing then changes for any device.
5. Restore, as above.
6. When everything works, delete the data on the old computer with `docker compose down -v`, and delete its `overwatch_key`.

**If the address has to change:** point the DNS record at the new address, and take the old address out of `OVERWATCH_HOSTS` without adding the new one. Devices that use the name then keep working, but OverWatch cannot be opened by its address. Adding the new address means trusting a new certificate on every device (step 3).

## 9. Problems

Start with the log. In the OverWatch folder:

```
docker compose ps
docker compose logs --tail 50
```

`ps` should say `healthy`. If it says `Restarting`, the last lines of the log say why.

| What you see                                                               | What to do                                                                                                                                                                     |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Set OVERWATCH_HOSTS in the .env file next to compose.yml`                 | `.env` is missing, has another name (Windows may save it as `.env.txt`), or has no `OVERWATCH_HOSTS`.                                                                          |
| `… is not a host name or an IP address`                                    | In `OVERWATCH_HOSTS`, leave out `https://` and the port.                                                                                                                       |
| `bind source path does not exist: …/overwatch_key`                         | The key file is not in the folder. Put your copy back. Make a new key only for a new server.                                                                                   |
| `The encryption key … may not be read by OverWatch Server`                 | On Linux: `sudo chown 1000 overwatch_key`.                                                                                                                                     |
| `… cannot be opened with this encryption key`                              | This is not the key the data was made with. Nothing was changed. Put the right key back, then run `docker compose up -d --force-recreate`.                                     |
| `… was written by a newer OverWatch Server`                                | You went back to an older version. Run the newer one, or restore an older backup (step 7).                                                                                     |
| `port is already allocated` or `address already in use`                    | Another program uses port 443. Set `OVERWATCH_HTTPS_PORT=8443` in `.env` and run `docker compose up -d`. The new address ends in `:8443`, also on devices you already set up.   |
| No setup code in the log                                                   | It is shown only while no Editor is paired. Print one with the command in step 4.                                                                                              |
| "That code is not right, or it is no longer valid."                        | Codes last 10 minutes and work once. Make a new one.                                                                                                                           |
| "Too many wrong codes. Wait 10 minutes and try again."                     | Wait. Paired devices are not affected.                                                                                                                                         |
| "Open OverWatch at https://… and try again."                               | You used a name or address that is not in `OVERWATCH_HOSTS`. Use the one shown.                                                                                                |
| The name is not found, but the address works                               | Check the DNS record, and that the device uses the UniFi gateway for DNS.                                                                                                      |
| The browser warns about the certificate                                    | This device does not trust it yet: see step 5. On an iPad, check the switch in **Certificate Trust Settings**. If every device warns, look in the log for `A new certificate authority was created`. |
| It opens on the server itself, but not on other devices                    | Mac: check **Allow privileged port forwarding to external machines** (step 4). Mac and Windows: check that the firewall lets Docker Desktop through on your network.            |
| The page opens, but the console cannot be reached                          | Use the console's IP address in Settings. Check ports 443, 7441 and 12445 (step 6). On a Mac, check the **Local Network** permission (step 4).                                 |
| Cameras are listed, but there is no video                                  | The server must reach the console on port 7441.                                                                                                                                |
| An iPad asks for a code again                                              | Its website data was cleared, or it was opened another way (Chrome, Safari, icon, or by address). Use the usual way, or **Pair again**.                                        |
| OverWatch is gone after a restart of the computer                          | Windows and Mac: did someone sign in, and did Docker Desktop start (step 2)? On any computer: after `docker compose stop` it stays off until `docker compose start`.             |

**More logs.** The server also keeps its own, which last longer than Docker's: `app.log`, and `unlock.log`, a record of every door action and the device that asked for it. To copy them into the folder:

```
docker compose cp overwatch:/data/logs ./logs
```

API keys, tokens and camera addresses are left out of them. `docker compose logs` can show a setup code: wait until it is 10 minutes old before you send that text to anyone.
