# Comments

A comment should say what the code cannot. That means the non-obvious reason for something, a constraint or workaround, unidiomatic code that would otherwise look like a mistake, a reference, the reason a bug fix is written the way it is, or a known gap. If a comment restates the code, delete it. If the code needs a comment to be understood, improve the code first.

Comments, JSDoc, test descriptions and docs describe the code as it is today. Don't refer to how it used to be ("replaces…", "previously…", "no longer…", "phase A"). That history belongs in the commit message and PR description.
