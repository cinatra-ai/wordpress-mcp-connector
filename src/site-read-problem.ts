// Why the host did not hand over a piece of a site's settings.
//
// Three things can stand behind a missing value, and each needs its own
// sentence. The host does not expose the piece (an older version): the read
// gives `null` and no problem. The host refuses the reader: only an admin of
// the organization that owns the site may read it. Or the read failed.
//
// No directive: the server page classifies the error, the client cards read
// the sentence (see wordpress-site-tools-health.ts for the reason).

export type SiteReadProblem = "refused" | "failed";

export const SITE_READ_PROBLEM_TEXT: Record<SiteReadProblem, string> = {
  refused: "You need to be an admin of the organization that owns this site.",
  failed: "This could not be loaded. Reload the page to try again.",
};

/** The reason the host's typed refusals carry. It is the same for an unknown
 * site and for a reader without the role, so it names no site that exists.
 * The refusal of the server list carries no reason: see serversSentence in
 * wordpress-site-tools-card.tsx. */
const REFUSAL_REASON = "not_authorized_for_instance";

export function siteReadProblemOf(error: unknown): SiteReadProblem {
  return (error as { reason?: unknown } | null | undefined)?.reason === REFUSAL_REASON
    ? "refused"
    : "failed";
}
