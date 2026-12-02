// A fixture repo's commands, as the scan would read them from its build files.
import { type Command, parseMakefile } from "../../src/context/commands.ts";

export const parseCommandsFor = (files: Record<string, string>): Command[] => (files.Makefile ? parseMakefile(files.Makefile) : []);
