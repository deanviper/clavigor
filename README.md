# Clavigor

A small Discord bot that rewards server boosts and can give a holder role. It runs on GitHub Actions: no server, no database, nothing to install. Both jobs are off until you switch them on.

## Boosts

- A set number of boosts hold a reward spot (20 by default). The rest wait in line, oldest first.
- On the 25th of each month, every boost that holds a spot and has been on for 30 days without a break earns 5,000 raffle tickets. A boost that stops starts again at zero.
- One message in your boosters channel shows the spots and the waiting line. It is edited in place and never pings anyone.
- Each month's list is saved as a CSV on the `boosters-data` branch.

A bot is not told how many boosts one person has, so keep boost messages switched on in the server's System Messages Channel. When Discord cannot say whose boost stopped, the list marks it so you can settle it with **Actions > Boosters correct by hand**.

## Set Up

1. In the Discord Developer Portal, create an app, turn on **Server Members Intent**, and invite it with no permissions:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=0`
2. In your boosters channel, give the bot View Channel, Send Messages, Embed Links, Attach Files and Read Message History.
3. In the System Messages Channel, give it View Channel and Read Message History.
4. In the repository, open Settings > Secrets and variables > Actions and add:

| Name | Value |
|---|---|
| `DISCORD_BOT_TOKEN` (secret) | the bot token |
| `GUILD_ID` | your server ID |
| `LEADERBOARD_CHANNEL_ID` | your boosters channel ID |
| `BOOSTERS_ENABLED` | `true` |

Optional: `PAYOUT_DAY` (1 to 31 or `last`), `MAX_SLOTS`, `COUNT_FROM` (a launch date as `YYYY-MM-DD`).

Keep the repository private: the lists hold Discord IDs.

## Change the Words

Edit [`boosters/message.md`](boosters/message.md) and commit. The channel follows on the next hourly run, or at once with **Actions > Boosters hourly > Run workflow**. If the file is broken or too long, the run fails, says why, and the old message stays.

## Holder Role

Give the bot Manage Roles, place its role just above the holder role and below every staff role, then set `HOLDER_ROLE_ID` and, after a dry run, `HOLDERS_ENABLED` = `true`.

Upload `holders-YYYY-MM-DD.csv` to [`holders/upload/`](holders/upload):

| Column | Content |
|---|---|
| `discord_id` | the member's Discord ID |
| `app_username` | optional, shown on the booster lists |
| `standing` | `holder` or `none` |
| `staked` | an amount, instead of or as well as `standing`; set `HOLDER_MIN_AMOUNT` |

The job only takes back a role it gave or has been managing. A doubtful list changes nothing.

## Tests

```
node --test boosters/boosters.test.mjs holders/holders.test.mjs
```
