# The skill shelf

Skills that contributors add for the resident AI engineer (the brain) wait here. **No brain loads a skill from this
folder.** Merging one changes nothing for anyone, so a skill can be reviewed and measured before it is used.

- One folder per skill, named as the skill: `shelf/<name>/SKILL.md`, plus optional `references/`, `templates/`,
  `assets/` and `scripts/`, and the skill's test cases in `evals/`.
- Check it before the pull request: `agentogami skill check clients/brain/skills/shelf/<name>`.
- An operator can try a shelf skill on their own deployment from Studio (Admin, Brain skills): paste it, check it, switch
  it on. It can be switched off again at any time.
- A maintainer promotes a skill to a default set of the brain after it was measured with and without the skill.

How to write one: [docs/ADDING-A-SKILL.md](../../../../docs/ADDING-A-SKILL.md).
