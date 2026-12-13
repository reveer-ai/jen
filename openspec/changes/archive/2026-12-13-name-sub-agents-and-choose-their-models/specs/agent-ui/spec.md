## MODIFIED Requirements

### Requirement: The whole path works live
With Docker running and model credentials configured, a UI live check SHALL:
1. start its own runtime on `openai/gpt-6.2-sol`, spawn a root with `workspace`, and open its page in a headless browser
2. ask in the textbox for a UI with a button that asks the agent
3. click that button once a version above 0 shows
4. pass when the agent receives a message from the owner asking from that version

Without credentials or Docker, it SHALL behave as the existing live checks do.

#### Scenario: Publish, swap and ask
- **WHEN** the check clicks the button in the UI the agent published
- **THEN** the agent receives a message from `owner` asking from that UI's version, with the button's context
