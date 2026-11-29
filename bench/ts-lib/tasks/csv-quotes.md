Bug: the product import breaks on real CSV files. A product named `"Tea, green"` is split in two, and files saved on Windows (CRLF line endings) keep a `\r` in the last field.

Make `parseCsv` in `src/csv.ts` follow RFC 4180:
- a field may be quoted with `"`; inside quotes, a comma or a line break is part of the field, and `""` is one `"`;
- lines end with `\n` or `\r\n`;
- empty lines are skipped (outside quotes); a final line break does not add a row;
- fields are not trimmed;
- an unclosed quote throws an error.

For example, `parseCsv('a,"b, c","say ""hi"""\r\n"x\ny",z\r\n')` is `[["a", "b, c", 'say "hi"'], ["x\ny", "z"]]`.

`importProducts` must work with such files. Add tests.
