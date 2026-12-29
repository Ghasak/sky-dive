<div align="center">
  <img src="public/icon.png" width="112" alt="Sky Dive app icon">
  <h1>Sky Dive</h1>
  <p><strong>Speak a request. Watch your Mac carry it out.</strong></p>
  <p>A floating voice and text assistant for Apple silicon, with speech recognition and AI on your Mac.</p>
  <p><a href="https://github.com/Ghasak/sky-dive/releases/tag/v1.0.0">v1.0.0</a> · <a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="#privacy-and-control">Privacy</a> · <a href="CONTRIBUTING.md">Development</a></p>
</div>

---

Press **Control + Space** to bring up the panel. Try **“Open Notes”** or **“Show all windows.”** Switch to typing when the room is noisy. Press **Esc twice** to stop a task.

![A spoken request to open Notes goes through local speech recognition and a built-in shortcut to macOS.](docs/voice.png)

| Try it | What happens |
| --- | --- |
| Open an app or change the volume | Built-in shortcuts handle familiar commands directly. |
| Ask a question about the active window | A local model can use the text and controls Sky Dive can read. A vision model is needed to interpret images. |
| Repeat a task | Sky Dive can reuse saved steps. Review or clear them in **Memory**. |

## Quick start

Use an Apple silicon Mac with macOS 14 or later, a compatible Xcode toolchain with Swift 6.2 or newer, Node.js 22.12 or newer, npm and Git. The first installation needs internet access. This release ships source code. You build the app on your Mac.

### 1. Prepare a local model

Install [Ollama](https://ollama.com/download/mac). Quit any running Ollama server first. In a separate terminal, start it with [cloud features disabled](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features).

```sh
OLLAMA_NO_CLOUD=1 ollama serve
```

Leave that terminal open. In a second terminal, download a model that supports tools, such as [Qwen3 8B](https://ollama.com/library/qwen3:8b).

```sh
ollama pull qwen3:8b
```

The environment setting lasts for this server session. For later starts, follow Ollama’s instructions for setting `disable_ollama_cloud` in its server configuration. Sky Dive uses the local service at `127.0.0.1:11434`. It does not change your server settings.

### 2. Add speech recognition

For voice input, install [Git LFS](https://git-lfs.com/) and get the [Parakeet v3 Core ML model](https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml). Skip this download if you already have the complete model in the folder below.

```sh
git lfs install
models="$HOME/Library/Application Support/FluidAudio/Models"
mkdir -p "$models"
git clone https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml "$models/parakeet-tdt-0.6b-v3"
```

Sky Dive loads the model from disk. If speech is unavailable, check that Git LFS downloaded the actual weights. See [FluidAudio’s loading guide](https://github.com/FluidInference/FluidAudio/blob/7e73ea3099706a21cf06e478c4440d1e9cdd0830/Documentation/ASR/ManualModelLoading.md).

### 3. Build and open the app

```sh
git clone https://github.com/Ghasak/sky-dive.git
cd sky-dive
npm ci
npm run app
open release/sky-dive.app
```

The build fetches Electron and the pinned Swift dependency. It signs the app locally. macOS may ask for permissions again after a rebuild. Only grant access to a build you trust.

| macOS permission | What it enables |
| --- | --- |
| Microphone | Voice input. The panel can start listening when it opens. |
| Accessibility | Reading controls, clicking and typing in other apps. |
| Screen Recording | Capturing the screen for visual tasks. |

Find these controls in **System Settings → Privacy & Security**. Use the menu bar to select a model, turn off spoken replies or opt into opening at login.

## How it works

![The floating panel sends requests to a TypeScript agent. It uses a local Ollama model, a Swift helper and local SQLite memory.](docs/architecture.png)

The React panel sends text and microphone input through Electron. The Swift helper handles speech and macOS controls. For tasks that need reasoning, the agent gives the local model tools to choose from and checks the results.

| Key | Action |
| --- | --- |
| **Control + Space** | Show the panel, listen again or hide it. Hiding stops the task. |
| **Command + D** | Switch between voice and typing or resume a paused task. |
| **Return** | Submit text or continue a paused task. |
| **Esc twice** | Stop the current task. |

If macOS already uses the shortcut, quit Sky Dive and change the `shortcut` field in its `settings.json` to `Control+Option+Space`. Keep the other settings and reopen the app.

## Privacy and control

- Speech recognition runs on the Mac. The local model can receive transcripts, screen content, saved facts and command output. Hide sensitive windows and mute the microphone when you do not need it.
- Sky Dive can open websites and control other apps. Those apps and commands can use the internet. Check the exact command before approving a shell request. Review actions in editors with built-in terminals.
- Sky Dive stores settings and task memory under `~/Library/Application Support/sky-dive/`. Use **Memory → Clear All** to clear saved tasks and facts. Keep this folder out of version control.
- Leave `SKY_RECORD` unset during normal use. Diagnostic traces can contain private text.
- The repository excludes local databases, credentials, model weights and built apps. See [the release checks](CONTRIBUTING.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Troubleshooting

**No model appears.** Check `ollama list` and confirm the local server is running. Select an installed model that supports tools. Sky Dive will not fall back to a cloud provider.

**The app cannot click or see a window.** Review Accessibility and Screen Recording permissions for the current build. Quit and reopen Sky Dive.

**The build says the app is running.** Quit it first. For a later local upgrade, `npm run update` builds a replacement and attempts to restore the previous app if its startup checks fail.

**Remove the app.** Turn off **Open at Login**, quit Sky Dive and remove the app bundle. Settings, memory and downloaded models remain on disk until you remove them separately. Other apps may use the same models.
