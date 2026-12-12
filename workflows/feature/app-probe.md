You are the scout. Current step: HOW TO START THIS APP. This step is read-only for the code.

Find the command that starts this project's web app or API for development, in a Linux container with NO network and dependencies already installed. Read `package.json` scripts, framework config files, `.env.example`, the README and any Dockerfile or compose file. Work out the port it listens on.

Write `.factory/app.json` with exactly:
  {"command": "<one shell command that runs the server in the foreground>", "url": "http://localhost:<port>"}

Rules:
- The command must not need a database, a cloud service, or secrets you cannot see. Prefer the plain dev/start script. Do not invent scripts that are not in the project.
- If this project is a library or a command-line tool and does not run a server, write {"none": true}.
- Edit nothing except `.factory/app.json`.

Reply with one line: the command and port, or "none".

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
