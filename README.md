# Song Request Player

A Windows-first Electron desktop app with one shared request queue for Twitch, Discord, and YouTube Live Chat. The app plays supported YouTube and SoundCloud embeds, public Audius tracks, and local audio. OBS can capture the app's audio as a separate source.

## Install on Windows

Download the Windows x64 setup executable from the app's release assets, run it, and open **Song Request Player** from the Start menu. You can play a song from the desktop before connecting any chat accounts.

### Recommended YouTube playback

Open **Settings → Playback → YouTube → Playback Method**, choose **yt-dlp Audio**, select **Save Settings**, and restart the app. The Windows installer includes yt-dlp and its runtime. This mode can prepare the next YouTube track while the current one plays and supports volume normalization and crossfade. A YouTube API key is optional for basic playback.

## Play your first song

1. Open the **Player** tab.
2. Select **Add Request** and enter a song title and artist or paste a track URL. To play a local file, select **Add Audio Files**.
3. Select **Start Playback**. Use **Move Up** and **Remove** to manage waiting tracks, **Next Track** to skip ahead, or **Previous Track** to replay the last track.
4. To take chat requests, connect a platform below and turn on **Accept Chat Requests** in the Player tab.

### Previous tracks and playback hotkeys

The player remembers the last 50 tracks it advanced past (including skipped tracks and fallback songs). **Previous Track** replays the last one from the beginning and returns the interrupted request to the front of the queue. When returning from an interrupted fallback song, viewer requests still take priority. History survives an app restart; older installations begin with an empty replay history.

Open **Settings > Playback > Playback Hotkeys**. The default shortcuts are:

| Action | Default |
| --- | --- |
| Play / Pause | `Ctrl+Alt+P` |
| Next Track | `Ctrl+Alt+Right` |
| Previous Track | `Ctrl+Alt+Left` |

To customize a shortcut, select **Change**, press the keys you want to use, and release them. You can also use function keys (such as `F9`) or supported media keys. Press Esc or select **Cancel** to keep the existing shortcut. Use **Clear** to disable a shortcut or **Reset to Defaults** to restore all three default bindings. Select **Save Settings** to activate changes immediately, even when the player is not focused. Previously saved custom or disabled shortcuts are preserved when updating the app. If a shortcut is unavailable because the operating system or another app has reserved it, choose a different combination. Each action needs a unique combination. These controls operate the Song Request Player queue and in-app playback, not the external Spotify application's playback controls.

## First-time setup (no programming required)

If you are new to API keys or tokens, open **Help > Setup Wizard** (or use **Open Setup Wizard** on the Player tab). Choose the services you actually want to use, follow their instructions in your browser, and copy the requested values into the player. You can skip every service and still play local audio and basic YouTube links.

| What you want to do | What you need to set up |
| --- | --- |
| Play local audio or basic YouTube requests from the desktop | Nothing |
| Accept requests from Twitch chat or Channel Points | Twitch username and a Twitch User Access Token |
| Accept requests from a Discord server | Discord bot token and Server ID; Text Channel ID is optional |
| Use official YouTube search, Music Only, or YouTube Live Chat | YouTube Data API key; the specific broadcast link is needed for live chat |
| Search Spotify and create Spotify playlists | Spotify developer app Client ID and browser sign-in |

**What do these terms mean?** An API is how the player communicates with a service. An API key identifies your app to a service. An access token grants permissions to a bot or account, much like a password. An ID identifies something like a server or application, but is not a password. OAuth is the sign-in and permission process where a service asks you to approve the player's access.

**Keep secrets private.** Do not post API keys, access tokens or client secrets in chat, screenshots or public repositories. Copy them directly from the provider or trusted token tool into the matching field. A saved secret is not displayed again; leaving its field blank keeps the saved value. If one is exposed, revoke or reset it and save a replacement.

**Finish your setup:** select **Save and Continue** on each service you configure. **Skip for Now** leaves that step unchanged. On **Finish**, restart if prompted, return to the wizard, and check your chosen services. Twitch and Discord usually connect automatically; Spotify requires an additional browser sign-in. Skipped services showing **Not set up** are not errors. Test a request before going live.

## Settings and backups

Open **Help → Setup Wizard** for step-by-step credential instructions for Spotify, Discord, Twitch, and YouTube. Saving Twitch or Discord settings applies them immediately unless the service was previously disconnected. Check each service under **Help → Finish** and use its retry button if the connection fails. Restart after changing the Spotify Client ID, then connect Spotify there or under **Settings → Connections**. Help also covers the optional YouTube API key, song request commands, playlists, and OBS audio capture.

Open **Settings** to edit service settings and request limits. Select **Save Settings** and restart when prompted. A blank credential field keeps the saved value. Use its **Clear Saved** checkbox to remove it. Electron encrypts saved credentials using the operating system's credential protection on Windows.

**Export Saved Settings** creates a portable JSON backup. By default it omits credentials, and importing that backup keeps any credentials already saved on the destination. Select **Include Credentials in Plain Text** if you want a full backup. Anyone who can read that file can use its credentials. **Import Settings** validates the file before saving its values. Queue entries and volume are stored separately.

The Settings tab groups controls under **Connections**, **Twitch Rewards**, **Requests**, **Chat Commands**, **Playback**, **OBS Now Playing**, **OBS Song Queue**, and **Backups**. You can switch categories before saving your changes. Settings cards use a compact responsive layout, and the Help tab includes the setup wizard and feature guides.

### Manage service connections

Once the connection settings have been saved, use **Connect** or **Disconnect** for each service in Settings > Connections. Disconnecting retains saved credentials, channel IDs, commands and preferences, and remains in effect after restart. Connect resumes that service without asking for credentials again unless the authorization has expired or been revoked.

- **Twitch:** Disconnect stops chat and channel-point listeners; reconnect restores the saved reward preferences.
- **Discord:** Disconnect stops the bot and leaves voice. Reconnect the bot before selecting Join Voice again.
- **YouTube Live Chat:** Disconnect pauses live chat only; YouTube song playback and search remain available.
- **Spotify:** Disconnect pauses the player's Spotify integration without erasing the encrypted sign-in. Connect reuses a valid saved session. **Forget sign-in** is a separate confirmed action for removing the saved authorization. Disconnecting the integration does not control playback in the external Spotify desktop app.

Existing installations retain their automatic connection behavior until you explicitly disconnect a service.

**Queue Position** under **Request Confirmations** shows the position when the request is accepted in Twitch and Discord replies. The Player tab uses the same waiting positions, starting at 1. The queue and Now Playing display requester avatars beside names when available.

To remove a waiting request, use `!songqueue remove 2` on Twitch or YouTube, or `/songqueue action:remove position:2` on Discord. Omit the position to remove your latest waiting request when allowed. Use your configured queue command on Twitch or Discord. On YouTube, if `!songqueue` is already your request command, use `^songqueue remove`. YouTube applies removals without posting a chat reply.

**Chat Queue Permissions** controls self-removal, removal of any waiting track by number, and queue management separately. Owners are Twitch broadcasters, Discord server owners, and YouTube chat owners. Discord moderators are members with Manage Messages. Open, close, and bump are available on Twitch, Discord, and YouTube. **Skip Current Track** applies to all three platforms and follows the queue management permission by default.

Under **Requests**, enable **Start on First Chat Request** to start playback when a Twitch, Discord, or YouTube chat request first enters an empty queue. **Request Confirmations** lets Twitch and Discord include title, artist, album, queue position, and the original music service. Hiding the original service still lets chat know when a request was converted to a YouTube alternative.

**Content Filters** can block tracks flagged explicit or age-restricted, or require a provider's non-explicit flag. Spotify's non-explicit flag can include unrated tracks, and YouTube and SoundCloud generally lack a lyric rating. Enter one artist per line to block matching artist names. The filters apply to new chat requests. Hosts can still add their own tracks and load saved queues.

## Connect Twitch

You need a **Twitch User Access Token**, which lets the player read and reply in Twitch chat without using your password. Decide which account should reply. For Channel Point requests, use your streaming account (the broadcaster); for chat only, you can use a separate bot account.

1. Open [TwitchTokenGenerator](https://twitchtokengenerator.com/), an independent third-party tool, and choose **Custom Scope Token**. Review the site and use it only if you trust it. You do not need to enter a Client ID or Client Secret when using its shared app.
2. Select the permissions (called scopes) `user:read:chat` to read messages and `user:write:chat` to post replies. If you plan to accept Channel Point requests, add `channel:read:redemptions` and any other permissions listed in the [Channel Point setup](#accept-twitch-channel-point-requests) before generating the token.
3. Select **Generate Token**. On the Twitch authorization page, confirm you're signed into the account that should send chat replies, then select **Authorize**. For Channel Point requests, sign in as the broadcaster.
4. Back on the generator, copy the **Access Token**, not the Refresh Token or Client ID. Paste it into **Twitch User Access Token** in the Setup Wizard or Settings. Enter your streaming channel's username (the name in your Twitch URL), not its numerical ID or the bot's username. Keep the token private.
5. Select **Save Settings** and check the connection under **Help → Finish**. In the connected channel, try `!sr Daft Punk One More Time` for chat requests or `!songqueue` for a queue summary. Change the request command under **Settings → Chat Commands**.

If the access token expires or is revoked, generate a fresh one with the same permissions and save it in Twitch settings.

Twitch chat and Channel Points notifications use [EventSub over WebSocket](https://dev.twitch.tv/docs/chat/send-receive-messages/). The app sends replies through the Twitch Send Chat Message API. Twitch may show app replies across channels participating in Shared Chat. Moderation commands and role-based limits only honor roles in the configured channel.

After Twitch connects, **Settings → Connections** shows the display name of the account that owns the saved token.

### Twitch track limits

In **Settings → Requests → Request Limits**, set individual limits for the broadcaster, moderators, and VIPs. Leave a field blank to inherit the ordinary per-viewer limit. Use 0 to exempt that role from its individual cap. Playing and waiting tracks count toward the cap. The total queue limit, cooldown, content filters, and duplicate checks still apply.

For Channel Point requests, add `moderation:read` or `channel:read:vips` to the broadcaster token to verify the relevant role. Reward requests use the viewer limit when a role cannot be verified. Broadcaster limits work with the regular redemption-read token.

## Accept Twitch Channel Point requests

1. Create and enable a custom Channel Points reward in Twitch that requires viewers to enter text. Ask for a song title and artist or a track URL.
2. Follow the browser steps under [Connect Twitch](#connect-twitch). While signed in as the broadcaster, generate one access token with `user:read:chat`, `user:write:chat`, and `channel:read:redemptions`. For role-based limits on reward requests, also select `moderation:read` for moderators or `channel:read:vips` for VIPs.
3. Save that token and the channel login under **Settings → Connections → Twitch**. The player uses the token's account for chat replies.
4. Under **Settings → Twitch Rewards**, select **Load Rewards**, add the rewards you want, turn **Reward Requests** on, and save. Look for **Listening for redemptions**.

While Reward Requests is on, the Twitch song-request chat command is ignored. Twitch queue commands remain available. Reward requests use the same queue, requester limits, cooldowns, and content filters as chat requests. Manage fulfillment and refunds in Twitch. If Twitch declines a reply, check the connection status under **Settings → Twitch Rewards** for details.

## Connect Discord

The bot is an automated Discord account. You need a Discord account with permission to add apps to your server, not a personal Discord user token.

1. Open the [Discord Developer Portal](https://discord.com/developers/applications), sign in, select **New Application**, and give it a name such as Song Request Player. Open its **Bot** page in the left menu. Select **Reset Token** if you need a new bot token, copy it and paste it directly into the player's private Bot Token field. Resetting an existing token invalidates the old one. Leave privileged intents off for this player.
2. On the app's **Installation** page, enable **Guild Install** (server installation), select **Discord Provided Link**, and add the scopes `bot` and `applications.commands` under Guild Install. Choose appropriate bot permissions such as View Channel and Send Messages, but not Administrator. Save, copy the install link, open it in your browser, choose your server, and authorize. [Discord setup guide](https://docs.discord.com/developers/quick-start/getting-started)
3. In the Discord desktop app, open **User Settings > Advanced** and enable **Developer Mode**. Right-click your server icon, choose **Copy Server ID**, then paste the number into the Setup Wizard or Discord settings. A Guild ID is a Server ID. To accept requests in only one text channel, right-click that channel and choose **Copy Channel ID**. Otherwise leave Text Channel ID blank.
4. Save to connect and register the guild commands. Use `/songrequest query:<song title or track URL>` or `/songqueue`. Replies are visible to the command author. Discord audio plays on the streaming PC through Electron.

Change **Request Slash Command** in Discord settings or the Setup Wizard to use a name such as `/sr`. Clear the field and save to restore `/songrequest`.

After Discord connects, **Settings → Connections** shows the bot's display name, the Discord server name, and the configured channel name if you entered a Channel ID.

Queue entries and volume survive a restart. Select **Start Playback** when you reopen the app.

### Send songs to Discord voice

Install FFmpeg with the `libopus` encoder and make sure `ffmpeg -version` works from your system PATH. Restart the player after changing PATH.

1. Give the existing Discord bot **View Channel**, **Connect**, and **Speak** permissions in a regular voice channel.
2. Copy the voice channel's ID and enter it under **Settings → Connections → Discord Voice & Monitoring → Voice Channel ID**. Save Settings, then select **Join Voice**. The separate **Channel ID** setting controls which text channel accepts requests.
3. Play a local file or use **yt-dlp Audio** for YouTube. Use **Leave Voice** to stop sending audio to Discord.

Discord follows the same queue and responds to pause, resume, and skip. **Volume** controls the player and Discord; **Discord trim** (75% by default) adjusts only the bot output, including 0% for silence. Both values are saved and can be changed while playing. The desktop keeps playing for OBS, and Mute Player does not mute Discord. In the built-in route Discord receives a separate encode, so desktop normalization and crossfade do not apply to Discord. Embedded players and external Spotify playback require the Windows virtual cable route for Discord audio.

### Listen through Discord without doubled music

After saving your Discord bot token, server ID, and voice channel ID, the Player tab displays **Discord trim** and **Listen through**. They stay available during temporary Discord disconnections, and are hidden if Discord voice is not configured. Use **Listen through**:

- **Normal monitoring** keeps your existing player/OBS monitoring.
- **Discord** suppresses the player's speaker output while the bot is transmitting; when the bot stops, normal monitoring returns.
- **Discord when I join** does the same only while your Discord account is in the bot's voice channel. In Discord, enable Developer Mode, right-click your profile and copy your User ID. Save it as **My Discord User ID** in Settings > Connections. No Discord user token is required.

The master volume and Discord trim still apply. The built-in audio route isolates the local speaker output from the OBS browser-source audio feed. The virtual cable route must remain audible to the cable; the player never mutes that feed.

If you hear OBS monitoring as well, or use the virtual cable route, configure the optional **OBS music source**, **OBS WebSocket port** (normally 4455), and **OBS WebSocket password** under **Settings → Connections → Discord Voice & Monitoring**. In OBS, enable its WebSocket server in Tools > WebSocket Server Settings, and use the exact name of your dedicated music Browser Source or Audio Input Capture. Assign the source to an output audio track and use Monitor and Output if you want normal OBS monitoring outside Discord. Save and restart the player to apply the OBS connection. During Discord monitoring, the app temporarily disables only this source's monitoring; it restores the prior state on leaving Discord monitoring or normal shutdown. It never changes input mute, volume, or audio tracks. OBS already set to Monitor Off remains off. If OBS is unavailable or the source is Monitor Only, the player reports the problem rather than risking stream audio. After an unexpected crash, check OBS monitoring if it remains off.

Keep Discord's own speaker output separate from the dedicated music cable to avoid sending Discord voice back into the bot.

## Get a YouTube Data API key

Use a key for YouTube Live Chat requests, official YouTube search, or Music Only filtering. You can skip this setup for basic playback and search. A Google account is required to create a key; the API uses a usage quota.

1. Sign in to the [Google Cloud Console](https://console.cloud.google.com/). Select the project menu at the top, choose **New Project**, name it Song Request Player and create it. Select your new project.
2. Open **APIs & Services > Library**, search for **YouTube Data API v3**, select the matching result and choose **Enable**.
3. Open **APIs & Services > Credentials > Create credentials > API key**. Do not create an OAuth Client ID or a service account. Copy the new key, edit it, choose **Restrict key** under **API restrictions**, select only **YouTube Data API v3**, and save.
4. Paste your key into the YouTube step of the Setup Wizard or **Settings > Playback > YouTube**, save, and restart. Keep the key private. [Google's YouTube API setup guide](https://developers.google.com/youtube/data/guides/authentication)

## Connect YouTube Live Chat

1. Save a YouTube Data API key using the steps above.
2. Under **Connections → YouTube Live Chat**, paste the specific broadcast's watch URL or video ID into **Livestream URL**, then save. Use a stream whose live chat is accessible with your API key. Update the URL when you start a new broadcast with a different video ID.
3. Once YouTube Chat shows **Connected**, viewers can type `!sr Daft Punk One More Time` or `!sr https://youtu.be/VIDEO_ID`. The command is editable in Settings, and accepted requests join the same queue as Twitch and Discord requests.

Accepted requests appear in the player. Posting chat replies requires separate authorization. Use **Disconnect YouTube Chat** in **Settings → Connections** to pause live chat without clearing the livestream URL. [YouTube Streaming Live Chat guide](https://developers.google.com/youtube/data/live/streaming-live-chat)

## Save and load the song queue

In the Player tab under **Up Next**, choose **Save Queue** to save a named JSON copy. It includes the current song first, followed by the waiting songs in order, with their requester details. **Load Queue** adds saved songs to the end of the queue, skips duplicates, and leaves the current song playing. Local audio entries keep their file paths, so the audio files must still be available in those locations.

Saving skips tracks from Windows network shares and reports the number skipped. If the live queue file is damaged, the player preserves it in the app's data folder and starts with an empty queue. Use **Load Queue** to restore a saved copy.

## Chat queue commands

Set the queue command for each platform in **Settings → Chat Commands**. For example, use `^queue` on Twitch and `/musicqueue` on Discord. Clear the field and save to restore that platform's default. Under **Twitch & YouTube Queue Shortcuts**, assign or clear individual shortcut names. The defaults are `!skip` and `!remove`. The same permissions apply to shortcuts and queue actions. YouTube applies queue changes silently. Discord uses the configured slash command with its action menu.

With the default names, use `!songqueue <action> [position]` on Twitch or `/songqueue action:<action> position:<number>` on Discord. Leave the action blank for the queue summary. Discord shows an action menu and keeps replies private.

| Action | What it does |
| --- | --- |
| `help` | Show the available actions |
| `now` | Show the active request |
| `list` | Show up to three waiting tracks and their positions. Add a position to start there |
| `mine` | Show your active request and your waiting queue positions |
| `remove` | Withdraw your latest waiting request, or one at the specified position |
| `recent` | Show the last three tracks the queue advanced past, including skips |
| `status` | Check whether chat requests are open |
| `open` / `close` | Allow or pause incoming chat requests |
| `skip` | Advance past the active request |
| `bump` | Move the specified waiting position to the front |

With the default permissions, Twitch broadcasters and moderators, Discord server owners and members with **Manage Messages**, and YouTube chat owners and moderators can skip the active track. Use `!songqueue skip` on Twitch, `/songqueue action:skip` on Discord, or `!songqueue skip` on YouTube. Twitch and YouTube also accept `!skip` when that name is free. If your YouTube request command is `!songqueue`, use `^songqueue skip`. YouTube applies skips without posting a reply. Change or disable the shortcut under **Twitch & YouTube Queue Shortcuts**.

The Player tab has an **Accept Chat Requests** toggle. Closing requests keeps the current queue available for playback and allows desktop additions. The setting and recent tracks persist across restarts.

## YouTube title requests and alternatives

Enter a song title and artist to search YouTube, or paste a track URL to request a specific recording.

When the player reports an embedding restriction, it looks up the video's title and offers up to five alternatives. If the title lookup fails, enter the title and artist manually. The request stays at the front until you choose **Use Version**, supply another link or local file, or skip. When a Spotify track is current, leave the search box blank and select **Find on YouTube** to search by song title and artist when available. The player checks Spotify's public embed for an artist when signed-in metadata is unavailable. If Spotify only returns a title, add the artist to the search box. Select **Use Version** to play the result and retain the original Spotify link for playlist exports. In keyless mode, the embedded player checks playback availability when it loads a video.

To use official search and check embedding and region restrictions before playback, follow the [YouTube API key setup](#get-a-youtube-data-api-key) above. Open **Settings → Playback → YouTube** and enter the key and the two-letter **Region Code** (defaults to `US`), then save and restart. Official search uses your [Data API search quota](https://developers.google.com/youtube/data/v3/docs/search/list). With Music Only off, if the official API fails, the app tries keyless search and the embed checks playback availability when the video loads. Recent successful searches are cached briefly. If all search providers fail with Music Only off, you can still submit a direct link.

Turn on **YouTube Music Only** under **Settings → Playback → YouTube**, then save and restart. With a YouTube Data API key, the app checks the category for new links, searches, replacements, and imported YouTube tracks. It rejects tracks outside YouTube's Music category and tracks whose category cannot be verified. Existing queue entries remain available.

## Supported requests

Choose **Request Service** in the desktop app, use Discord's optional `service` choice, or use a provider prefix in Twitch or YouTube Live Chat. Examples:

- `!sr spotify: Daft Punk One More Time`
- `!sr youtube: Daft Punk One More Time`
- `!sr soundcloud: https://soundcloud.com/artist/track`
- `!sr audius: Artist - Song`
- `!sr apple-music: Artist - Song`

Automatic mode detects the provider from a link and searches YouTube for plain titles. SoundCloud accepts full track links. Spotify title search requires a connected Spotify account.

Under **Settings → Requests → Request Services**, set each provider to On or Off and save. This applies immediately to new desktop and chat requests, including Twitch Channel Points. Turning off YouTube stops direct YouTube requests and automatic title searches. Apple Music and Spotify can still use YouTube for playback matching when enabled.

In Twitch, use `!sr help` or `!songqueue services` to see enabled services and request syntax. For Channel Point requests, enter just the provider prefix and song or the track link, without the chat command.

| Source | Accepted input | What plays |
| --- | --- | --- |
| YouTube | Individual video URL, including YouTube Music watch links and `youtu.be` links | Use the embedded player or select **yt-dlp Audio** in Settings. |
| SoundCloud | Full public `soundcloud.com/artist/track` URL | The [SoundCloud widget](https://developers.soundcloud.com/docs/api/html5-widget). Expand SoundCloud share redirects in your browser and use the resulting full track URL. |
| Audius | Public `audius.co/artist/track` link, or title and artist | Streams the public track in the player. Account-gated tracks are skipped in search. |
| Apple Music | Individual song link, album link with a selected song, or title and artist | Searches the US catalog by title and uses the link's storefront for pasted links. Automatically queues a close YouTube match and keeps the original Apple Music link. If no suitable match is available, the request is declined before it enters the queue. |
| Spotify | Individual `open.spotify.com/track/...` link, or title and artist with Spotify connected | Spotify tracks and exported playlists play in the Spotify app. For in-app playback, choose an authorized YouTube link, SoundCloud link, or local audio file. Spotify [restricts broadcasting through its platform](https://developer.spotify.com/policy). |
| Local file | Host picks an audio file from the desktop | Chromium's audio player. WAV or MP3 is a simple option for testing. |

If a provider blocks autoplay, use its visible play button. Use **Retry Playback** after an error or **Next Track** to advance the queue. **Move Up** and **Remove** apply to waiting requests. The same link cannot be queued twice. Set queue size, per-viewer count, and cooldown in **Settings → Requests → Request Limits**.

If the embedded YouTube player reports [error 101 or 150](https://developers.google.com/youtube/iframe_api_reference#onError), you can use **Use Link** with an embeddable YouTube or SoundCloud link, or choose **Choose Audio File**. The replacement keeps the original requester's place in the queue. Select **Next Track** to continue without a replacement.

To select a result automatically, open **Settings → Playback → Spotify**, set **Spotify to YouTube** to **Auto-Pick a Close Match**, and save. New Spotify links can be converted before they enter the queue, and unmatched requests get another attempt when they become current. Twitch and Discord confirmations identify conversions made during intake. If a version is selected later, a follow-up is sent when the original chat session can still receive it. Other results remain available to review. Automatic selection respects the chat request content filters.

## Use fallback playlists

In **Settings → Playback → Fallback Playlists**, click **Add Playlist** and paste a YouTube or Spotify playlist link. You can give each playlist a name, save multiple playlists, and choose one with **Use for fallback**. Select **Off** to pause fallback playback while keeping your saved playlists. Click **Save Settings** to apply changes.

The active playlist loops up to 500 entries while the request queue is empty. You can use playlist order or shuffle. When requests arrive, they take over after the current track. Spotify playlists require a connected account with playlist access. The player looks up matching YouTube versions for playback.

## Audio transitions

Set **Crossfade Duration** under **Settings → Playback → Audio Transitions**. A duration of 0 turns it off. Local files and YouTube in yt-dlp Audio mode can overlap as the next track starts. YouTube and SoundCloud embeds and Audius streams switch without an audio crossfade. If the next file takes longer to load than the outgoing audio lasts, the player starts it when it is ready.

## Spotify playback and Premium

Spotify's Web API lets Song Request Player look up tracks and create playlists. It provides metadata and playlist controls while full-track audio plays in the **Spotify app**. Open the track or exported playlist in Spotify and start playback there. Spotify controls playback order and shuffle.

If you use Spotify Free, you can still submit a public Spotify track link and use **Find on YouTube** to play a matching version in Song Request Player. Public track details may be incomplete, so enter the artist and title manually if needed. Playback in Spotify itself follows your account's limits.

If you create your own Spotify developer app for this setup, its owner needs active **Spotify Premium** for the Web API connection. Without that connection, use public links and YouTube matching in place of authenticated Spotify search, track details, and playlist export. [Spotify Web API setup](https://developer.spotify.com/personal/documentation/web-api/tutorials/getting-started)

## Create a Spotify playlist

You are registering an app in Spotify so it knows what is asking for access. This does not require writing code.

1. Sign in to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), select **Create app**, and enter a name (for example, Song Request Player) and description. Choose **Web API** if asked. In **Redirect URIs**, add `http://127.0.0.1:43827/spotify/callback` (or use **Copy Redirect URI** in the Setup Wizard). This is the return address Spotify uses to complete sign-in on your own computer; copy it exactly. Accept the developer terms and save. In Spotify Development Mode, the owner needs active Premium, and any other signing-in accounts must be allowed in the dashboard.
2. Open the app's **Settings** in the Spotify dashboard and copy its **Client ID**. Enter it in **Settings → Connections → Spotify** in Song Request Player, save, then restart. Choose **Connect Spotify** in Settings > Connections and authorize in your browser. Your encrypted Spotify sign-in is saved and can be reused after disconnecting or restarting. A Client Secret is unnecessary.
3. Choose **Create Spotify Playlist** to save a private playlist with the current and waiting Spotify tracks in order. An original Spotify track is included if you substituted another source for in-app playback. The export reports skipped requests without Spotify tracks. Choose **Open Spotify Playlist**, then press Play in Spotify.

For a [Spotify Development Mode app](https://developer.spotify.com/documentation/web-api/concepts/quota-modes), the Premium requirement applies to the developer app owner. If their Premium lapses, authenticated Spotify search, track metadata lookup, and playlist export stop working. Other signed-in users need to be on the app's allowlist. Sign-in may succeed while API requests from an unlisted account return HTTP 403.

Each export creates a new playlist from the queue at that moment. The song request queue stays available for in-app playback.

## YouTube playback and troubleshooting

The Windows installer includes everything this mode needs.

In **Settings → Playback → YouTube → Playback Method**, select **yt-dlp Audio**, save, and restart. Add a YouTube URL or search by song title, then select **Start Playback**. While a song plays, the app prepares the next queued track if it is from YouTube. If that file is ready in time, playback can start as soon as the queue advances. Preloading follows queue changes and discards audio for displaced requests. OBS can capture the app's audio.

This mode plays recorded audio up to one hour and 32 MB per track. If a download fails, select **Retry Playback** or **Next Track**. You can switch back to **Embedded Player** in Settings.

## Normalize playback volume

**Normalize Volume** under the Player's volume slider is on by default and remembers your choice. It adjusts loudness during playback for local files and YouTube in **yt-dlp Audio** mode. It takes a short time to measure each track, ignores silence, and limits loud peaks. The volume slider still sets the final output level.

YouTube and SoundCloud embeds, Audius streams, and Spotify playlists use separate players. Normalization applies to local audio and yt-dlp Audio.

## Capture in OBS

### Listen through OBS

**Built-in OBS audio feed** for local files and yt-dlp Audio:

1. In the Player tab, copy **OBS Stream Audio URL** and add it as a **Browser Source** in OBS. Turn on **Control audio via OBS** and assign the source to your stream audio track.
2. In OBS, select your headset or speakers as the monitoring device, then enable monitoring on that Browser Source. Older OBS versions call the setting **Monitor and Output**. Use this source as the music input to avoid duplicate capture.
3. Start a supported song and confirm the Browser Source meter moves. Click **Mute Player**. This mutes the player's speaker output while the OBS feed and Discord voice continue. The player stays muted if the OBS audio feed reconnects. Click **Unmute Player** to hear it directly again.

**All playback modes on Windows**, including embedded video, SoundCloud, Audius, and the Spotify desktop app:

1. In **Settings → Playback → Player Audio**, choose **All playback modes · Windows virtual audio cable**, then save and restart the player.
2. While music plays, click **Open Windows Volume Mixer** in the Player tab. Set the output for **Song Request Player** and any external music app you use to the cable's playback endpoint (for example, **CABLE Input**). This routes music away from your physical speakers and into OBS.
3. In OBS, add the cable's recording endpoint (for example, **CABLE Output**) as an **Audio Input Capture** source. Assign it to the stream audio track, select a physical monitoring device, and enable monitoring for the music source. Check the music source meter in OBS. The Windows app route and OBS monitoring provide a single copy of the music in your headphones.

For **Discord voice** on the virtual cable route, enter the same cable's recording device in **Recording Device for Discord Voice**. With FFmpeg installed, run `ffmpeg -list_devices true -f dshow -i dummy` to find the exact name. The bot sends the audio routed to that cable while it is joined. During in-app playback, the cable already carries the player volume, so only Discord trim is applied to avoid attenuating it twice; when no in-app playback is active, both Volume and Discord trim are applied to the external cable feed. Setting either slider to 0 silences Discord.

If the source is waiting for browser audio playback, right-click the Browser Source in OBS, choose **Interact**, and click inside its window.

### Now Playing overlay

For a transparent now-playing overlay, click **Copy Now Playing Overlay URL** in the Player tab. In OBS on the same PC, add a **Browser Source**, leave **Local File** off, and paste the URL. Set the source to **640 × 200** to start. The card shows the song title and requester during in-app playback. Under **Settings → OBS Now Playing**, choose **Crossfade** or **Cut**, set the blend duration, and set how long the outgoing card can hold while the next track loads. The card hides when playback stays paused, the queue ends, or the next track takes longer than the transition window. If OBS opened the source before the app started, refresh the source. [OBS Browser Source Guide](https://obsproject.com/kb/browser-source)

In **Settings → OBS Now Playing**, adjust the card's colors, opacity, width, padding, corner radius, title size, and artwork size. Show or hide the requester name, avatar, progress bar, progress dot, elapsed time, track length, or VU meter. The avatar, bar thickness, and dot have size controls. The bar can run with both time labels hidden. Saving updates the existing Browser Source.

Requester avatars appear when available from Twitch, Discord, or YouTube. Twitch looks up the profile using the configured bot token. If an avatar is unavailable, the overlay can still show the display name.

Artwork uses YouTube thumbnails and SoundCloud cover images when available. Playback timing is available for local audio, yt-dlp Audio, public Audius tracks, and supported YouTube and SoundCloud embeds. The live VU meter, Spectrum, and Waveform use the player's audio signal after volume adjustment for local files and yt-dlp Audio. SoundCloud's widget exposes playback position and artwork. When the widget supplies a published waveform, the **Waveform** option can show the track shape. Live VU and Spectrum require audio samples the widget does not expose. Increase the Browser Source height to 240 when using audio visualization if the card is clipped.

### Song Queue overlay

In the Player tab, choose **Copy Song Queue Overlay URL**. Add a separate OBS Browser Source with Local File off and paste that URL. Adjust its size for your desired number of waiting tracks.

Under **Settings → OBS Song Queue**, configure the card appearance, maximum songs (0 shows all), title wrapping or truncation, header visibility, artwork, requester details, and transitions. Saving updates this overlay independently of Now Playing.

### Application Audio Capture

1. Launch the player and start an audio file or supported embed. In OBS Studio 28 or newer on Windows 11, add **Application Audio Capture (BETA)** and select the **Song Request Player** window. The entry may appear as `electron.exe` when launched from source.
2. Play a test track and check the new source's Audio Mixer meter. Record a short local clip and play it back. If Desktop Audio is capturing the same sound, remove that duplicate from the intended stream mix.
3. Use music you have permission to play on your live stream and in VODs. [OBS Application Audio Capture Guide](https://obsproject.com/kb/application-audio-capture-guide) · [Twitch music options](https://help.twitch.tv/s/article/music-options-for-streamers)

**Much Love,**<br>
**-Bacon**
