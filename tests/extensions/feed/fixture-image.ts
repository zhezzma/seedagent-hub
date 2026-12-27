import type { FeedReadImage } from "../../../src/extensions/feed/types.js";

// Synthetic 96 × 40 two-pass comparison, no external network or third-party image.
export const fixtureImage: FeedReadImage = {
    sourceUrl: "https://example.com/raster.png", contentType: "image/png",
    base64: "iVBORw0KGgoAAAANSUhEUgAAAGAAAAAoCAIAAACO8WhuAAAAbElEQVR4nO3QQQnAMBAAwajIuwrOQSxVUZVUVSXUQSkcIQcZWAHLtH4MfdSWHxQPECBAgAAVDlACKO5rdn8W43xmBwgQIECAAAECBAgQIECAAAECBAgQIECAAAECBGhnIAECBAgQoNoBApTrBSr1b7RXrt5uAAAAAElFTkSuQmCC",
};
