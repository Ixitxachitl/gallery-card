# Gallery Card

A modern, Home Assistant–styled gallery card with a **thumbnail strip + large preview**, **image & video support**, **modal pop‑out**, **date picker**, and an optional **horizontal layout** where thumbnails are stacked vertically on the left with the preview on the right. Captions and sorting are fully configurable via **regex on the full filename including extension**.

<img width="702" height="528" alt="image" src="https://github.com/Ixitxachitl/gallery-card/blob/main/images/preview.png?raw=true" />
<img width="702" height="528" alt="image" src="https://github.com/Ixitxachitl/gallery-card/blob/main/images/preview2.png?raw=true" />

---

## Features

* ⚡️ Fast thumbnail strip with **tight spacing** and current‑thumb **auto scroll‑into‑view**
* 🖼️/▶️ **Images & video** in the same gallery (video opens in modal; preview shows still)
* 🎛 **Show/Hide images & videos** independently (`show_images`, `show_videos`)
* 🗓️ **Date picker → folder pattern** (e.g., `MM-DD-YY`, `YYYY/MM/DD`)
* 🔎 **Captions & sort keys via regex on full filename** (incl. extension)
* 📐 **Horizontal layout option** (`horizontal_layout`) with **sidebar width** and **gap** controls
* 🧩 **Visual Editor** support (no YAML required, but YAML works too)
* 🎨 **Native Home Assistant Dashboards styling**

---

## Installation

### HACS (Custom repository)

1. **HACS →** ⋯ menu → **Custom repositories**.
2. **Repository URL:** `https://github.com/Ixitxachitl/gallery-card`
   **Category / Type:** **Frontend** → **Add**.
3. Find **Gallery Card** in HACS → **Install**.
4. If resources are not auto‑added, manually add:
   **URL:** `/hacsfiles/gallery-card/gallery-card.js`
   **Type:** `Dashboard`.

### Manual

1. Download `gallery-card.js` from **Releases**.
2. Place in `/config/www/gallery-card.js`.
3. Add resource:
   **URL:** `/local/gallery-card.js`
   **Type:** `Dashboard`.

---

## Usage

Minimal example:

```yaml
type: custom:gallery-card
media_dir: media_source/snapshots
```

Full example (with horizontal layout & toggles):

```yaml
type: custom:gallery-card
media_dir: media_source/snapshots
folder_pattern: MM-DD-YY
file_pattern: ^(\d{2}:\d{2}:\d{2})_.*\.[^.]+$
file_time_regex: (\d{2}:\d{2}:\d{2})
thumb_height: 72
thumb_gap: 1
preview_max_height: 480
captions: true
badges: true
show_images: true
show_videos: true
horizontal_layout: true
sidebar_width: 146
layout_gap: 8
```

> **Tip:** `horizontal_layout: true` stacks thumbnails vertically on the left and shows the preview on the right. `sidebar_width` (px) sets the left column width; `layout_gap` (px) sets the gap between the sidebar and preview.

---

## Options (also available in the Visual Editor)

> **Defaults shown here are the card's runtime defaults when a value is omitted.**

| Option               | Type      | Default               | Description                                                                                                                     |
| -------------------- | --------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `media_dir`          | string    | — *(required)*        | A Home Assistant **Media Source** root or subfolder. Examples: `media_source/snapshots`, `media_source/cameras/FrontDoor`.      |
| `folder_pattern`     | string    | `MM-DD-YY`            | How to convert the selected date into a folder path. Tokens: `YYYY`, `YY`, `MM`, `DD`. Supports nested paths like `YYYY/MM/DD`. |
| `file_pattern`       | regex str | `^(.+)$`              | **Caption regex** applied to the **full filename including extension**. Uses capture group 1.                                   |
| `file_time_regex`    | regex str | `(\d{2}[:_\-]\d{2}[:_\-]\d{2})` | **Sorting regex** on the **full filename**. The first capture group becomes the descending sort key. The default matches `HH:MM:SS`, `HH_MM_SS` and `HH-MM-SS`. |
| `thumb_height`       | number    | `72`                  | Thumbnail height in pixels.                                                                                                     |
| `thumb_gap`          | number    | `1`                   | Gap (px) between thumbnails.                                                                                                    |
| `preview_max_height` | number    | `480`                 | Max height (px) of the preview media.                         |
| `captions`           | boolean   | `true`                | Show captions (thumb + preview overlays).                                                                                       |
| `badges`             | boolean   | `true`                | Show 🖼 / ▶ badges on thumbnails and preview.                                                                                   |
| `show_images`        | boolean   | `true`                | Include image files.                                                                                                            |
| `show_videos`        | boolean   | `true`                | Include video files.                                                                                                            |
| `horizontal_layout`  | boolean   | `false`               | `true` = thumbnails left, preview right.                                                                                        |
| `sidebar_width`      | number    | `146`                 | Width (px) of the left thumbnail column in horizontal layout.                                                                   |
| `layout_gap`         | number    | `8`                   | Gap (px) between the thumb column and preview in horizontal layout.                                                             |
| `max_items`          | number    | `1000`                | Show at most this many items per date, keeping the newest. `0` = unlimited.                                                     |
| `page_size`          | number    | `200`                 | Thumbnails added to the strip per render chunk.                                                                                 |
| `thumb_cache`        | boolean   | `true`                | Keep generated thumbnails in this browser so files are not downloaded again on later visits. See [Thumbnails](#thumbnails).     |

---

## Thumbnails

Home Assistant has no thumbnail endpoint for local media, so the card has to download each file once to make its thumbnail. It then scales the picture (or a video frame) down to strip size and keeps only the small copy.

* With `thumb_cache: true` (default) the small copies are stored in the browser (IndexedDB) for 30 days, up to 5000 thumbnails. Opening the gallery again downloads nothing for thumbnails that are already stored.
* The **↻** button rebuilds the thumbnails for the selected date. Use it if a file was replaced under the same name.
* The stored thumbnails stay on the device after you log out of Home Assistant. Set `thumb_cache: false` on shared computers; that also deletes what was stored.

## Date picker

The picker starts on today. While it is left on today it moves to the new day at midnight; once you pick another date it stays there until you pick today again. The card does not poll for new files: press **↻** to see media added since the last load.

---

## Signed URLs and `ip_ban_enabled`

Home Assistant serves media through signed URLs that expire after 24 hours, and it counts every request with an expired or rejected signature as a failed login. With `ip_ban_enabled`, a gallery that reuses old URLs can therefore ban the device that is viewing it.

The card guards against this:

* Signed URLs are reused for a few hours at most, and the gallery reloads itself with new ones before the URLs on screen can expire (for example on a wall tablet that stays on the dashboard for days).
* A URL that failed to load is never requested again.
* After a reload, media is requested one file at a time until Home Assistant has accepted a request. If Home Assistant rejects one (HTTP 401/403), the card stops loading, shows a notice, and waits for you to press **↻**. That costs at most two failed requests, so keep `login_attempts_threshold` at 3 or higher.

---

## Media directory setup

This card reads from **Local Media** (Home Assistant **Media Source**). Define your folders in `configuration.yaml` if you haven’t already:

```yaml
homeassistant:
  media_dirs:
    snapshots: /media/Snapshots
```

Then use `media_dir: media_source/snapshots` in the card config. Your folder structure should contain subfolders matching your `folder_pattern` (e.g., `08-07-25`) with media named like `05:53:24_08-07-25.jpg` or `.mp4`.

---

## Regex cheat sheet

* **Time (start of filename):** `^(\d{2}:\d{2}:\d{2})`
* **Time (anywhere), keep only the time:** `^.*?(\d{2}:\d{2}:\d{2}).*$`
* **Everything before first underscore:** `^([^_]+)`
* **Entire filename incl. extension:** `^(.+)$`

> The card uses **capture group 1** for both caption and sort key (where applicable).
