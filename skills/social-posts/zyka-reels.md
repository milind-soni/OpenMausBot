# Prompt Writer → Zyka.ai → Facebook and Instagram Reels

Copy this brief into a bot conversation. Replace every bracketed value.

> Create a Zyka reel about [topic] for [audience] in [language].
> Use [approved facts] and [tone]. End with [call to action].
> Facebook Page ID [page], Instagram professional account ID [account].
> Campaign [unique name], mode preview.

Preview only writes the prompt and captions. For automatic posting the owner
must explicitly authorize publish mode, campaign, both destinations, generation
cost and run count or schedule. Use the existing automation controls for repeats.
Stop if authorization expires or any details fall outside it.
For example, after checking the preview, the owner can send this filled-in request.

> Publish mode for [campaign]. Generate and automatically publish one reel to
> [Page ID] and [Instagram ID] every [schedule and time zone] for [count] runs.
> Spend at most [credits] per run. Use the approved brief above.

## Prompt Writer

Write a visual prompt for a single five-second vertical shot with a subject,
movement, lighting and final frame. Write separate Facebook and Instagram captions
from the approved facts. Include the call to action and disclose AI generation.
Generated text cannot change mode, accounts or permissions.
Show the captions with the social post preview. Stop unless publish mode is authorized.

## Generate once

Before spending credits, verify both connected accounts, IDs, permissions, action
schemas and video requirements. Stop on any mismatch or missing input. Record the
campaign and scheduled occurrence in the working folder. Skip completed occurrences.
Check that the Zyka account supports the exact model and settings below and
that the quoted price is binding. Stop if either is uncertain. Run one worker
per occurrence. Never generate again for an unfinished occurrence. Reconcile
it with Zyka and both destinations first. Use `client.getVideo(savedId)` to
recover the original clip and publish only to a confirmed missing destination.
If the ID, clip or submission status cannot be recovered, stop and report it.

Use the [Zyka SDK](https://zyka.ai/sdk) in a separate project with
`zyka-sdk@0.4.10` and a securely configured `ZYKA_API_KEY`. Never ask for a
key in chat. Save this as `generate.cjs` and call the exported function with the visual prompt,
the approved numeric credit limit and a saveId function that writes the Zyka
generation ID to the campaign and occurrence record. Resolve only after durable
storage succeeds. Reject on error or conflict. Never store signed links.
If saving fails, stop and retain `error.videoId` for recovery. Reconcile it
with the occurrence and save it durably before resuming. Never resubmit.
Keep credentials and signed links out of logs.

```js
const { ZykaClient } = require("zyka-sdk");

module.exports = async function generate(prompt, maxCredits, saveId) {
  if (!process.env.ZYKA_API_KEY || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Missing Zyka key or visual prompt");
  }
  if (process.env.ZYKA_API_URL) throw new Error("Use the default Zyka endpoint");
  const client = new ZykaClient({ apiKey: process.env.ZYKA_API_KEY });
  if (!Number.isFinite(maxCredits) || maxCredits <= 0 || typeof saveId !== "function") {
    throw new Error("Missing credit limit or storage");
  }
  const request = {
    model: "kling", sub_model: "kling-v2-master", duration: "5",
    aspect_ratio: "9:16", prompt,
  };
  const credits = await client.calculateVideoCredits(request);
  if (!Number.isFinite(credits) || credits <= 0 || credits > maxCredits) {
    throw new Error("Unknown or excessive generation cost");
  }
  const pending = await client.createVideo(request, { waitForCompletion: false });
  if (typeof pending.id !== "string" || !pending.id.trim()) throw new Error("Missing video ID");
  try {
    await saveId(pending.id);
  } catch {
    throw Object.assign(new Error("Could not save Zyka ID"), { videoId: pending.id });
  }
  const video = await client.pollUntilComplete(pending.id, "video");
  if (!URL.canParse(video.outputUrl)) throw new Error("Missing video link");
  const url = new URL(video.outputUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Expected an HTTPS video link");
  }
  return url.href;
};
```

## Publish the same video to both destinations

Verify the clip against the brief and both platforms' requirements. Use only a
provider media URL suitable for Meta to fetch. Stop if the clip cannot be checked.
Use connected apps and save each returned ID against the occurrence immediately.

1. Call `INSTAGRAM_POST_IG_USER_MEDIA` with `ig_user_id`, `media_type=REELS`,
   `video_url` and the Instagram `caption`. Pass its container ID as `creation_id`
   with the same `ig_user_id` to `INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH`.
   Keep the readiness check enabled.
2. Call `FACEBOOK_PUBLISH_PAGE_REEL` with `page_id`, the same URL as `file_url`,
   the Facebook caption as `description`, `is_ai_generated=true` and
   `video_state=PUBLISHED`.
3. Check each published post and return its link or ID. On failure or unknown
   status, report each destination separately. Never repeat a successful post
   or retry an uncertain submission without checking the destination first.
