## ADDED Requirements

### Requirement: A conversation page identifies named targets
The store SHALL remember each named direct child by ID when an addressed tool verifies its parent, before acting on it. The name SHALL survive deletion of that child and reopening the store. It SHALL appear beside calls to that ID in a page read without changing any saved item.

#### Scenario: A spawn was interrupted
- **WHEN** a worker discovers Writer's ID after losing the spawn result, successfully addresses it and deletes it, then restarts
- **THEN** its conversation pages name Writer on the calls to that ID even without a saved spawn result

#### Scenario: A refused target
- **WHEN** an agent attempts to stop its parent
- **THEN** the store remembers no child name from that lookup
