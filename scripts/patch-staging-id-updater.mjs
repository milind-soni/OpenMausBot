// electron-updater 6.8.9 sends a random id it keeps in userData/.updaterId with every update check
// (`x-user-staging-id`), only so a server can roll a release out to a share of installs. This app's releases set no
// stagingPercentage, and electron-updater decides a staged rollout on the computer itself (isStagingMatch), so nothing
// needs the id on the wire: the header is never set, and the file is never made unless a release asks for staging.
export function patchStagingIdUpdater(source) {
  const before = '        const stagingUserId = await this.stagingUserIdPromise.value;\n        client.setRequestHeaders(this.computeFinalHeaders({ "x-user-staging-id": stagingUserId }));';
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`Expected one updater staging-id header to patch, found ${count}`);
  return source.replace(before, "        client.setRequestHeaders(this.computeFinalHeaders({}));");
}
