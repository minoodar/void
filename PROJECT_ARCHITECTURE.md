# Project Architecture

## Adaptive Identity

`void-adaptive-identity.js` owns a decorative, one-shot SVG badge and `void-adaptive-identity.css` owns its responsive styling. `index.html` loads both. The badge reads `VoidApertureHost.discGeometry()` for the site's disc centre, updates position on resize and orientation changes, then disappears after about 2.8 seconds or the first user input. Device family, OS, browser, orientation, and standalone mode are classified separately. Android TV requires explicit TV-family UA evidence, no touch input, and large-display dimensions; uncertain Android displays keep a generic class. This module does not call or gate audio/player APIs.

## Local Audio

`void-music.js` owns the shared queue and its single native `HTMLAudioElement`. Device files enter through the multiple-file input or the File System Access picker, are checked using MIME type, known extension, and `canPlayType`, then pass through the existing `addEntries` queue. A local track uses one active Blob URL; source changes and player dismissal release it. Fatal media errors release it only when `currentSrc` still matches that URL. A rejected `play()` promise such as `NotAllowedError` keeps the source available for a user-gesture retry; the queued `File` or handle remains the source for a fresh URL if the media load itself fails.
