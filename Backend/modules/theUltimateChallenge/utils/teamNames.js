/** Longest allowed custom team name (after cleaning up spaces). */
const CUSTOM_TEAM_NAME_MAX = 30;

/**
 * Validate the custom team names typed by the admin.
 * Names are compared ignoring capitals, both within the list and against the
 * session's existing teams.
 * @returns {{ names: string[] } | { error: string }}
 */
const normalizeCustomTeamNames = (input, existingNames = []) => {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: 'Add at least 1 team name.' };
  }

  const existing = new Set(existingNames.map((name) => name.toLowerCase()));
  const seen = new Set();
  const names = [];
  for (const raw of input) {
    if (typeof raw !== 'string') return { error: 'Every team needs a name.' };
    const name = raw.trim().replace(/\s+/g, ' ');
    if (!name) return { error: "Team names can't be empty." };
    if (name.length > CUSTOM_TEAM_NAME_MAX) {
      return { error: `"${name}" is too long. Team names can be at most ${CUSTOM_TEAM_NAME_MAX} characters.` };
    }
    const key = name.toLowerCase();
    if (seen.has(key)) return { error: `"${name}" is in the list twice.` };
    if (existing.has(key)) return { error: `A team named "${name}" already exists in this session.` };
    seen.add(key);
    names.push(name);
  }
  return { names };
};

/** Replace characters that would create folders or break file names in the zip download. */
const toSafeFileNamePart = (value) =>
  String(value).replace(/[\\/:*?"<>|#%\x00-\x1f]/g, '-');

module.exports = { CUSTOM_TEAM_NAME_MAX, normalizeCustomTeamNames, toSafeFileNamePart };
