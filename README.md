# All Nations

Practice faith conversations **out loud** with people of other worldviews, then get coaching on how you did.

> “Go and make disciples of all nations.” (Matthew 28:19)
>
> “Always be prepared to give an answer to everyone who asks you to give the reason for the hope that you have. But do this with gentleness and respect.” (1 Peter 3:15)

## What it does

- **24 worldviews** to talk with, including Sunni and Shia Muslim, Orthodox and secular Jewish, Latter-day Saint, Jehovah's Witness, Hindu, Buddhist, Sikh, atheist, agnostic, New Age, Wiccan, ex-Christian and more. There's also a **Surprise me** option.
- **7 settings**: close friend, coworker, classmate, family member, neighbor, stranger at a coffee shop, or street/campus outreach.
- **3 difficulties**: Easy (curious and open), Medium (real objections), Hard (a well-read apologist for their own view).
- **3 ways to talk**:
  - **Push to talk**: hold the button (or the space bar) while you speak. Good when you're still learning a worldview.
  - **Phone call**: hands-free, back and forth like a real call. A real challenge.
  - **Type**: text chat. Replies can still be read aloud.
- **Coaching at the end**: what went well, what to work on, moments to try differently, scripture to study, and one thing to focus on next time.
- **Light history**: past conversations and their coaching are saved in your browser.

## It's free

- Voice uses the browser's built-in speech recognition and speech. There's nothing to pay for.
- The AI uses a free key that each person gets for themselves:
  - **Google Gemini (recommended)**: go to <https://aistudio.google.com/apikey>, sign in with Google, click **Create API key**, and paste the key into **Settings** in the app.
  - **OpenRouter**: free account at <https://openrouter.ai/settings/keys>. It uses OpenRouter's free models, with daily limits.
  - **Anthropic Claude** (optional, paid): the best role-play and coaching quality.

Each person's key is saved only in their own browser. It's never put in this repository.

## Best browsers

Voice input works in **Chrome**, **Edge** and **Safari** (desktop, iPhone and Android). Firefox can still type. The first time you talk, the browser asks for microphone permission.

## Put it on GitHub Pages

1. Create a new repository on GitHub (for example `all-nations`) and upload these files: `index.html`, `manifest.webmanifest`, `sw.js`, `css/`, `js/`, `img/` and `README.md`.
2. In the repository, go to **Settings → Pages**. Under **Build and deployment**, choose **Deploy from a branch**, pick `main` and `/ (root)`, and click **Save**.
3. After a minute your app is live at `https://<your-username>.github.io/all-nations/`. Share that link with friends or your church.

Or from a terminal, inside this folder:

```bash
git init && git add . && git commit -m "All Nations" && git branch -M main
```

```bash
gh repo create all-nations --public --source=. --push
```

Then turn on Pages as in step 2.

## Share a scenario with your group

Pick a worldview, setting and difficulty, then tap **Share this scenario**. The link opens All Nations with that scenario already chosen, so everyone in a small group can practice the same conversation. You can also write links by hand:

`https://jack-norby.github.io/allnations/?w=lds&r=coworker&d=medium`

- `w`: the worldview id from `js/personas.js` (or `surprise`)
- `r`: `friend`, `coworker`, `classmate`, `family`, `neighbor`, `coffee` or `outreach`
- `d`: `easy`, `medium` or `hard`

## Install it like an app

On iPhone, open the site in Safari, tap Share, then **Add to Home Screen**. On Android or desktop Chrome, tap **Install** on the home page. It opens full-screen with the gold-cross icon.

iPhones don't allow the browser's built-in speech recognition in home-screen apps, so there All Nations records your voice and has Gemini write down what you said. That needs a Gemini key (even if you chat with OpenRouter or Claude) and uses one extra free request per turn. When you chat with Gemini, the AI also hears your recording directly, so it starts replying while your words are still being written down. In Safari itself, the built-in recognition is used.

## Natural voices

By default, the people you talk with speak in lifelike Gemini voices, and each person keeps their own voice. This uses your Gemini key: one free request per reply. Google doesn't publish the free daily limit for voices. When it runs out, or if a voice doesn't load, the app quietly uses your device's built-in voice instead (until midnight Pacific, when the free limit resets). To always use the device's voice, go to Settings → Voice type → This device's voices.

## Run it on your computer

The app needs a small local web server, because browsers block the scripts when you just open the file:

```bash
python3 -m http.server 8765
```

Then open <http://localhost:8765>.

## Add or change worldviews

Everything about the people you talk with is in [`js/personas.js`](js/personas.js). To add a worldview, copy an entry and change its `id`, `label`, `group`, `blurb`, `names` and `brief`. The `brief` is what the AI reads to play that person, so describe how a sincere follower actually thinks and what they'd say.

The coaching instructions are in [`js/prompts.js`](js/prompts.js).

## Files

| File | What it is |
|---|---|
| `index.html` | The page and its screens |
| `css/styles.css` | Styles (white and gold) |
| `js/app.js` | Screens, conversation flow, history, settings |
| `js/personas.js` | Worldviews, settings, difficulties |
| `js/prompts.js` | Instructions for the conversation partner and the coach |
| `js/llm.js` | Connects to Gemini, OpenRouter or Claude |
| `js/voice.js` | Browser speech recognition and text-to-speech |
| `img/` | The gold-leaf cross, textures, and home-screen icons |
| `manifest.webmanifest` | Name and icons for installing it as an app |
| `sw.js` | Lets the installed app open quickly and always get the latest version |
