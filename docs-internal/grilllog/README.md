# Grill log

Persistent record of the questions and answers from grilling sessions. It keeps decisions and their context alive across sessions.

## Conventions

- One file per grilling session: `docs-internal/grilllog/YYYY-MM-DD-<topic>.md`.
- Record each question together with the user's answer, in the order asked. Keep a round's questions together.
- Append new rounds; never rewrite or delete earlier answers. To revise a decision, append a new entry that references the earlier one.
- Before grilling a topic again, read the existing logs and treat recorded answers as settled context. Ask only what is still open.
- Keep entries to the question and the answer; link ADRs and glossary entries instead of duplicating them.
