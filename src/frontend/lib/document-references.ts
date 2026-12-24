const SPLIT_CITATION = /\[([^[\]]+?)\][ \t\r\n]+\((pipelines\/[^\s)]+?\.pdf(?:#\d+)?|https:\/\/(?:docs|drive)\.google\.com\/[^\s)]+)\)/g;

/** A model often wraps a long citation so the title and path are not one link. */
export function joinSplitCitationLinks(text: string): string {
  return text.replace(SPLIT_CITATION, (_full, label: string, href: string) => {
    const title = label.replace(/\s+/g, " ").trim();
    return `[${title}](${href})`;
  });
}
