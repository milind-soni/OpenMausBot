---
name: animated-avatar
description: Generate a looping mascot-style GIF for a bot's avatar when the person asks for one.
---

# Animated avatar

For an explicit animated-avatar request, call `generate_image` with a square GIF and an English prompt. Use the person's visual direction to design an original mascot. Keep the face centered and readable at sidebar size. Ask for a small looping motion, such as a blink or a wave, with stable framing, no flashing, and no text.

```json
{
  "prompt": "Square avatar of a friendly teal owl mascot. Simple background, clear silhouette, centered in a fixed frame with room for a circle crop. Make a seamless loop with a slow blink and a small head tilt. Keep the colors and shape stable throughout.",
  "aspect": "1:1",
  "format": "gif"
}
```

The GIF is attached to the reply when the turn ends. To use it as the bot's picture, tell the person to download the GIF and choose **Upload image** in the bot's **Identity** settings. A GIF uses its own loop across the bot's activity states.

GIF generation requires an OpenAI GPT-Image-2.6 model (Sunburst or Flare). If the tool is missing or reports an unsupported model, explain that requirement. Offer a still image if the person wants one.
