// A value as one POSIX shell word: in single quotes, with a quote inside written as '\''.
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

// A value in a command the user copies: quoted only when it has a character the shell would treat specially.
export const shellWord = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : shellQuote(value));
