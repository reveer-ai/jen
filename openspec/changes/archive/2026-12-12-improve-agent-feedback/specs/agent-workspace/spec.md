## MODIFIED Requirements

### Requirement: write_file writes a whole file
`write_file` SHALL take `path` and `content`, write the content as UTF-8 as the whole file, creating its folders, and return the path and the number of bytes written. It SHALL fail without calling the runtime on content over 16 MiB.

After a successful write of a nonempty file of at most 4096 bytes and at most 100 lines, the result SHALL append the lines of the written content with the same numbering and long-line cutoff as `read_file`. A final newline ends the last line. For an empty file or a file over either preview limit, the result SHALL give only the byte count and path.

#### Scenario: Text that would break a heredoc
- **WHEN** the model writes content holding `$HOME`, backticks, both quotes, a trailing backslash and a line that is only `EOF`
- **THEN** the file holds exactly that content

#### Scenario: Both limits are inclusive
- **WHEN** the model writes 4096 bytes in 100 lines ending with a newline
- **THEN** the result shows lines 1 through 100 after the byte count and path

#### Scenario: Only the preview is omitted
- **WHEN** the model writes 4098 bytes on one line or 101 lines of two bytes each
- **THEN** the file holds the full content and the result gives only the byte count and path

#### Scenario: Empty file
- **WHEN** the model writes an empty string
- **THEN** the result gives zero bytes and the path without a numbered line
