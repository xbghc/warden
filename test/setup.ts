// Agent fixtures inherit the environment. Inherited Git variables must not point a spawned tool
// at a repository outside its fixture folder.
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase().startsWith('GIT_')) delete process.env[name];
}
