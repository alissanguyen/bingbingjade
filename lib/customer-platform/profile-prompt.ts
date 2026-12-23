/**
 * Dismissal of the optional "Make it yours" profile prompt on the account
 * dashboard. A display preference only: no database write. Read server-side
 * so a dismissed prompt never flashes back.
 */
export const PROFILE_PROMPT_DISMISSED_COOKIE = "bbj_profile_prompt_dismissed";
