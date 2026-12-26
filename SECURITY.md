# Reporting a vulnerability

Please keep security details out of public issues, discussions and pull requests.

Use [Report a vulnerability](https://github.com/sqsiek0/mutamonkey/security/advisories/new) when GitHub offers it. If the form is unavailable, open an issue titled "Request for a private security contact" with no technical details. Wait for a private channel before sending evidence.

Include the affected revision, operating system, Node.js and Connect IQ SDK versions, the impact and minimal steps to reproduce it. Use a synthetic project. Remove keys, tokens, personal paths and private source code. A run directory can contain a copy of the input project.

Please check the latest `main` when you can do so safely. There are no maintained release branches yet.

## Running Mutamonkey safely

Only use projects and SDK installations you trust. A run compiles code, uses your developer key and executes tests in the simulator. Keep the key outside the repository. Never give untrusted pull request code access to a signing key or a privileged runner. Review reports and logs before sharing them.
