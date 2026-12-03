# Math Hint Helper

A web page you open in Safari beside Goodnotes (Split View, iPadOS 27 or later). It watches the screen, checks your math with Claude whenever you pause writing, and asks before it shows any hint.

- `src/main.js` and `src/index.html` are the source. `docs/` is the built site served by GitHub Pages (index.html plus app.js, which bundles @anthropic-ai/sdk 1.11.0).
- Rebuild: `npm i && npx esbuild src/main.js --bundle --format=iife --target=safari17 --minify --outfile=docs/app.js && cp src/index.html docs/`
- Your API key is stored only in Safari's local storage on your iPad and sent only to api.anthropic.com.
- Zoom handling: after each check, Claude writes down the problem and your steps. The next check gets those notes plus the last screenshot where the problem was visible, so it keeps the context even when you're zoomed into a corner.
