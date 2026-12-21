# Job tracker app

A small installable web app (PWA) that shows a daily job shortlist and tracks applications.
It holds no data: on first open it asks for a private GitHub data repo and a fine-grained token
(stored only on the device), then reads `jobs.json` and reads and writes `status.json` there.
