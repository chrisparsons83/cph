/** The sizes a New idea is held to. The page imports this too, so it stays free of Node. */

/** GitHub's limits on one attachment, as `gh` enforces them. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/** The largest JSON body the server reads for a New idea, base64-encoded attachments included. */
export const MAX_IDEA_BODY_BYTES = 150 * 1024 * 1024;
