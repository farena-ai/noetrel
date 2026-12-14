# Image studio

## Optional Basalt images

Only the installation owner can enable this connection. Each installation starts without a Basalt grant.
Noetrel works without Basalt. Each owner supplies their own compatible server, GPU resources and models. No GPU access, model weights or Basalt binaries are bundled. The applicable third-party software and model licenses still apply.
The native client uses an existing compatible image server. It never installs models, looks for devices or needs a ComfyUI workflow.

1. In **Settings → Models & usage → Providers and plans**, add or reuse an OpenAI-compatible provider.
   Mark it local, enter your own private API base ending in `/v1` and save its API key. Use a chat model for conversation.
   Loopback means the computer running Noetrel. A hosted installation needs a private route from that server.
   Use an encrypted private network or HTTPS for another machine. Never expose an inference port publicly.
2. Search settings for **Basalt** under **GPU (remote ComfyUI)**. Select your provider in **Basalt images** and test it.
   Both image model discovery and image status must work. Choose automatic models or pin compatible defaults.
   **This server only** restricts processing to loopback. Private Local also enforces this restriction.
3. Choose **Allow photo processing** for authorized images and **Use for image requests in chat** for automatic requests.
   Select **Enable and save**. This uses the existing encrypted key. When a selected connection is down, fix it or
   explicitly select another engine. Disable the connection to withdraw consent. Removing the provider removes its grant.
4. In a personal web chat try “Draw a lighthouse at sunset.” Then “Change the background to snowy mountains.”
   For an explicit image turn use `/image` followed by the request. For ordinary questions use the regular chat and
   check the vision provider first. That provider can be different from the image engine.
5. To replace a person, attach the original first and an authorized portrait second. Ask to replace the person using
   the reference and describe what should stay unchanged. Select **Edit** on a specific picture to disambiguate.
   For a new scene, attach one or two portraits and ask to create a picture using them as references.
6. In **Image studio** choose Basalt, add an original, and optionally add references or a saved reference character.
   Use **Paint selection** to mark what can change, then **Use selection** and **Apply changes**. Use Expand canvas
   with a wider or taller aspect ratio for outpainting. Advanced settings depend on the selected model.
   Two-times resizing uses Lanczos interpolation. A reference guides appearance without guaranteeing identity.
7. Compare the result, download it or select an earlier version. Run again reuses the saved seed and settings.
   A variation requests another seed. Each result is a new Library item. Studio uploads and masks are saved too.
   Chat uploads are conversation-scoped. Deleting an input prevents exact replay. Treat Library exports and backups as private.
   Stopping a request ends the wait. Computation already accepted by a remote engine may continue.

If a model or adapter disappears, test again and select an available one. For a busy worker wait before trying again.
Check History before resubmitting after a disconnect. The client never retries an uncertain render on another provider.


### Isolated verification

Run `node --test "test/basalt*.test.ts"` with the normal development dependencies. With Playwright and its browsers
installed, run `node scripts/check-basalt.mjs` for Chromium and `node scripts/check-basalt.mjs mobile` for mobile WebKit.
These checks generate their own images, intercept the test provider and use temporary profiles.

For optional hardware qualification set `SARA_BASALT_URL` to your private API base and `SARA_BASALT_KEY_FILE` to a
private file containing the provider key. Run `node scripts/check-basalt-live.mjs` for discovery only. For an idle GPU,
set `SARA_BASALT_FIXTURES` to a directory of authorized synthetic 1024 × 1024 PNGs named `subject.png`, `face.png`
and `mask-test.png` (binary grayscale mask). Run `node scripts/check-basalt-live.mjs --render` to submit real jobs,
including concurrent requests. The script compares preserved pixels and checks reopening. Review the images saved
in a new ignored outputs folder. Check chat and vision restoration separately with your configured chat model.
Never store private files under the public source tree.

**Image studio** (in the sidebar under All places, right after Create; `#view=images`) is a workspace for
pictures: making them, editing them, keeping characters the same, running your own ComfyUI workflows and
training a style of your own. The **brand kit** and the **app and game assets** of a project are on that
project's **Ship** tab. It is the owner's only: household members, kids and the demo don't see it
(`/api/studio` answers 403, or 404 in the demo).

## Where the work runs

Drawing, editing, inpaint, outpaint, upscale, IP-Adapter, LoRAs and training run **only on the connected
GPU host** (a computer with ComfyUI, see [GPU.md](GPU.md)), through the one GPU queue (source `studio`,
kind `image`; training: source `train`, kind `train`). This server never draws or trains on its own CPU.

When the selected engine needs a GPU host, the primary action reads **Connect GPU host**. Open it
to see the connection steps and **Save and test** an address. History, workflows and other pages
remain available while the GPU is offline. **OpenAI** images (your key, paid per picture) can
still make a picture from words alone.

Icons, splash screens, store screenshots and sprite sheets are plain resizing work done on this server
(CPU), with a time limit of one minute per job and size caps (source pictures up to 4096 px, sprite sheets
up to 64 frames and 4096 px).

## New picture

The large preview shows the latest result, with recent pictures underneath. Pick a thumbnail to
preview it, choose **Compare** to look at two results, or open the full record in the Library.
A new studio shows a labeled example until your first result. The prompt and the controls sit
beside the preview on desktop and below it on a phone. The page keeps your draft as you move
between tabs and go back to chat during the same session. Links to tabs, such as
`#view=images:history`, work with browser Back and Forward.

Write what the picture shows, then choose **Generate image**. Size, style and engine are on the
main form. Open **Advanced settings** for the other controls:

- **Engine**: ComfyUI on your GPU host, or OpenAI (words only; styles, characters and workflows need
  ComfyUI).
- **Style**: a saved preset (see below).
- **Character**: someone who should look the same every time (see below).
- **Size**: square, portrait, landscape or wide; **How many**: one to four.
- **Brand of**: a project whose brand kit adds its colours and feel to the words (when the kit is on for
  pictures).
- Expert: a **Workflow** from your library instead of the built-in one, the **Model** (checkpoint, kept
  for next time) and a **Seed**.

**Working on** lists the jobs with their state (waiting for the GPU, sending, drawing, saving) and
Cancel. Finished pictures go to the Library and to Create → Everything she made.

## History and side by side

Every picture the studio made, newest first, searchable by words. Tick **Side by side** on two pictures
to compare them big; a picture made with **More like this** has **Next to the one it came from**.
**More like this** starts a new picture from the same words (the new one remembers where it came from).
**Edit** opens the picture editor (paint over a part, extend the edges, upscale, remove the background,
restyle), which also runs on the GPU host.

## Workflows and styles

**Your workflows**: ComfyUI workflows in API format (in ComfyUI: Workflow → Export (API)). Paste one,
choose a file (also a share file someone gave you) or copy one saved inside ComfyUI (through its tool
server). Each has a kind (pictures, clips, training, other) and the node your words go into.

- **Check** asks the GPU host which nodes and models are missing and lists them.
- **Share** downloads a `<name>.comfy.json` file with keys, tokens and passwords taken out.
- Image workflows can be picked on the New picture tab.

**Styles** are presets: words added after yours, words to avoid, a LoRA with its strength and a model.

## Characters

A character has a name, what never changes (face, hair, build), an outfit, and how it is kept the same:

- **Reference pictures** (up to six, from the Library or added here): IP-Adapter copies the face.
  Likeness sets how strongly.
- **A LoRA**: a LoRA file trained on the character, as ComfyUI lists it.
- **Words only**: the description (works with any engine).

**Make a reference sheet** draws front, side, back and three faces on one picture and keeps it with the
character. **Add her as a character** makes one from her portrait (companions, game art with her in it).

## Train a style

A small LoRA trained on **your own pictures only**, on the GPU host only:

1. Name it (a trigger word is made from the name unless you give one), set steps and size if you like.
2. Pick 5 to 40 of your own pictures. Only Library pictures you added yourself are offered: not ones she
   made or edited, and not ones that came from Discord, Telegram, add-ons or room archives.
3. Tick both consent boxes: these are my own pictures; nobody else can be recognised in them, or
   everyone who can has agreed. The words, their version, the time and each picture's file hash are
   kept with the training; a picture changed later is not trained.
4. **Get it ready**, then **Start training** when the GPU host is free. It goes through the GPU queue
   (kind `train`); when it is done it becomes a style.

It uses ComfyUI's own training nodes (`TrainLoraNode`, `SaveLoRANode`) or your own training workflow from
the library. ComfyUI saves the LoRA in its output folder (`loras/`); move it to `models/loras` on the GPU
host so pictures can use it.

## Brand kit (project → Ship)

Per project: name, tagline, voice, logos from the Library (main, small mark, for light and for dark
backgrounds), colours and fonts. Colours and fonts are the project's **design system** (Build tab), so
both always match. Where it is used, each with its own switch:

- **Pictures** she makes for the project get the brand colours and feel in their words.
- **Slides** made in a chat of the project use the colours, fonts and main logo (on the cover).
- **Websites** she builds for the project use the kit (it is in her instructions there).

**Write the brand files** puts `brand/logo-<role>.png`, `brand/brand.json`, `brand/README.md` and the
design token files into the project.

## Icons, splash screens and sprites (project → Ship)

From one picture (the small mark by default):

- **Icons**: Android mipmaps and the Play Store icon, the iOS `AppIcon.appiconset` with `Contents.json`,
  web favicon (`.ico`), PNGs, maskable icon and a manifest snippet, a Windows `app.ico`, macOS PNGs.
- **Splash screens** for phones and tablets, on the brand background.

From pictures you pick, in order:

- **Store screenshots** in the store sizes.
- **Sprite sheets**: `assets/sprites/<name>.png` with a TexturePacker-style `.json` of the frames.

Files go into the project's code folder, or are kept with the project (and downloadable on the card)
when it has none.

## In chat

- "Make a picture of Alex at a market stall in the ink comic style" (`image_make`; asks first)
- "What styles and characters do I have?" (`image_studio`)
- "Is my watercolour workflow ready on the GPU?" (`workflow_check`)
- "Save Alex as a character: short curly red hair, freckles" (`character_save`) and "draw Alex's
  reference sheet" (`character_sheet`; asks first)
- "Start training my sketchbook style" (`style_train`; only a training he prepared with consent on the
  page, asks first)
- "Set the brand colours of Lantern to blue and orange" (`brand_kit`)
- "Make the app icons for Lantern from the logo" (`app_assets`; asks first)

## For developers

Server: `src/imaging/` (comfy.ts the ComfyUI HTTP calls, recipes.ts the built-in workflows, store.ts the
tables, studio.ts the jobs, workflows.ts, characters.ts, train.ts, brand.ts, assets.ts), routes in
`src/routes/imaging.ts` (family `studio`), tools in `src/tools/imaging.ts`, the feature in
`src/features/imaging.ts`. Web: `web/studio.js`, `web/studio-ship.js`, `web/studio.css`. Tests:
`test/t212d-imaging.test.ts` (a fake ComfyUI; nothing real is called).
