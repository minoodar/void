# Podcast Stage 1

Owner feedback v2 raises the Podcast visual diameter to `0.85 × d` and adds the
standing-wave halo, antinode, shoulder, dust, voice-sparkle, and listener-halo
details. Variant B remains the default centre node so it rhymes with the orb X.
The 0.85 factor passes the existing nine-viewport layout matrix without changing
the row/triangle fallback, axis invariants, safe zones, or hit-target floor.

## Stage 2A — Podcast window (flag ON only)

The Podcast emblem now opens its own window after the waiting animation; it never
opens the Golden Folder music panel. Files: `podcast-window.js` / `.css` (sibling
glass dialog — Library → Show, two levels), `podcast-sample-data.js` (3 fictional
shows, 14 fictional episodes, no audio), `podcast-store.js` + `podcast-store.test.js`
(subscriptions + progress under `void.podcast.v1`, corrupt-storage safe). The CSS/JS
load dynamically from the flag-ON branch of `void-domains.js`; `index.html` is
untouched. Play buttons only dispatch `podcast:play` and show a marked Stage-2B
placeholder. With the local dev flag on, first run seeds subscriptions plus one
partial and one completed sample progress entry; otherwise the library starts
empty.

## Public podcast discovery

The library search has two scopes: **Discover** searches the public gPodder.net
podcast directory, while **My library** searches the visitor's subscriptions and
cached episodes. A result shows its artwork, title, author and a short description;
Add sends its RSS URL through the existing `void-podcast` Worker, feed parser and
subscription store. Pasted RSS URLs still use the same direct-add flow.
If a directory feed URL is stale, Add also tries the listed publisher homepage
through the Worker’s existing RSS autodiscovery. The result title links to that
homepage, and the URL is retained on the show when the feed has no site link.

Discovery calls `https://gpodder.net/search.json` from the browser. The service
allows public, unauthenticated JSON searches with CORS, so this feature adds no
API secret, D1 table or Worker route. Search terms go to gPodder.net. Directory
results are a public-catalogue index, not a complete crawl of every podcast site.
Only feeds accepted by the existing HTTPS-only Worker can be added; feeds and
publisher pages that are both insecure or unreachable show the existing feed
error and are not subscribed.
