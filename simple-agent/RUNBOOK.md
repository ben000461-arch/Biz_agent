# Running Biz_agent on the iMac

## Start it (three Terminal tabs, in this order)

Tab 1 — the local AI:
    ollama serve

Tab 2 — the public tunnel:
    ngrok http --url=oversized-extradite-unbroken.ngrok-free.dev 3000

Tab 3 — the bot:
    cd ~/Desktop/Biz_agent/simple-agent && npm start

## Is it working?
- Open https://oversized-extradite-unbroken.ngrok-free.dev/health — it should say {"ok":true}
- Message the bot on Telegram: "hello"

## If something is off
- Bot silent, /health works -> check Tab 3 for errors, Ctrl+C then `npm start`
- /health fails -> Tab 2 (ngrok) stopped; re-run its command
- Replies are very slow or fail -> Tab 1 (ollama) stopped; re-run `ollama serve`
- After a restart the bot forgets recent chat (memory is in RAM only). Pending yes/no offers are lost too.

## Keep the iMac awake
System Settings -> Lock Screen: "Turn display off on power adapter when inactive" = Never (or a long time)
System Settings -> Displays -> Advanced: turn ON "Prevent automatic sleeping on power adapter when the display is off"
Keep it plugged in, and don't close Terminal windows.
Quick check from Terminal:  pmset -g | grep -E " sleep| displaysleep"   (sleep should be 0)

## Never put in this file or in chat
API keys, bot tokens, .env contents, the Supabase service key.

# Running on Render (api.co-optech.com) — the normal setup from Dec 2026

The server runs on Render so a home Wi-Fi or power outage can't take co|op down.
Setup: `render.yaml` at the top of the repo (Starter plan + 1 GB disk at /var/data).

## Where things live
- Saved data (businesses, notes, encrypted connections, models list): /var/data/data
- Files the agent makes: /var/data/workspaces
- Render takes a snapshot of the disk every 24 hours.
- Secrets live only in Render -> coop-api -> Environment. Never in git, never in chat.
- No local model on Render (OLLAMA_HOST=off). Everything uses the hosted models.

## Everyday
- Deploy: push to phase1-plans. Render builds and restarts by itself (a few seconds offline, because of the disk).
- Is it up?  https://api.co-optech.com/health  -> {"ok":true}
- Logs: Render dashboard -> coop-api -> Logs.
- Restart: Render dashboard -> coop-api -> Manual Deploy -> Restart service.

## Never run the Mac copy and the Render copy at the same time
Both would answer Telegram and both would write their own copy of the data. The Mac copy is the
backup plan only: if Render ever has a long outage, stop Render, copy /var/data back, start the Mac.

## First-time setup order (so the Mac and Render never run together)
1. Create the Render service with TELEGRAM_BOT_TOKEN set to the word: setup. It starts empty and does nothing.
2. Stop the Mac copy, back up, copy the backup to /var/data, unpack it.
3. Only then add the real settings on Render, restart, and point api.co-optech.com at it.
