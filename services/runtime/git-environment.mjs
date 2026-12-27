// Git reads command-line config as one unit. Credential filters drop KEY_n,
// so remove the count and all values too, including orphaned or legacy entries.
// A launcher running in another checkout must not select its repository/index.
const inheritedGit=/^GIT_(?:CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)|DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXTERNAL_DIFF)$/i;

export function withoutInheritedGit(source=process.env){
  return Object.fromEntries(Object.entries(source).filter(([key])=>!inheritedGit.test(key)));
}
