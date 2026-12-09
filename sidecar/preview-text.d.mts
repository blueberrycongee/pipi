// Types of `preview-text.mjs`, shared by the app and the Node sidecars.

export interface PreviewTextOptions {
  /** Text used for an image whose Markdown alt text is empty. */
  imageFallback?: string;
}

export declare function previewMarkdownSource(value: unknown, options?: PreviewTextOptions): string;
export declare function stripUnclosedPreviewInlineMarkers(value: unknown): string;
export declare function clipPreviewMarkdown(value: unknown, maxChars?: number, options?: PreviewTextOptions): string;
