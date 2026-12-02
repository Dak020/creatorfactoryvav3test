# Smart Trim in Studio

## User experience
- Add a Smart Trim workspace in Studio for choosing a source clip, describing the moments to find, and setting a target length (7 seconds by default).
- Sample timestamped, reduced-size frames in the browser and ask Gemini Vision to identify relevant source intervals.
- Show the suggested montage as editable cut ranges with descriptions; allow cuts to be removed or rerun before rendering.
- Render the reviewed cuts through the existing sequence renderer, preserve source audio, preview the result, and save it as a new media asset in the current Studio project.

## AI key
- Add a Gemini preset in the existing AI provider settings. Smart Trim uses the signed-in user's active Gemini API key without exposing it to the browser.
- Google AI Pro does not itself include Gemini API access or an API key; the user needs a Gemini API key from Google AI Studio and its separate API quota/billing. The key stays in the app's secured AI settings.

## Technical approach
- Keep frame extraction and editing browser-safe; send only bounded JPEG frames, timestamps, prompt, duration, and source asset ID to an authenticated server function.
- Verify source-asset ownership server-side, validate the payload and Gemini output, and cap frames, prompt length, durations, and returned segment count.
- Use the existing renderer without modifying its core/audio implementation. Save the finished file to the existing media bucket and insert an owned `media_assets` record.
- Add focused tests for cut validation/duration fitting and frame-sampling constraints. No new database tables or dependencies.

## Out of scope
- Do not change hook creation, Telegram flows, or the renderer's audio implementation.
