export function repositoryFile(data) {
  return {
    type: "file",
    encoding: "base64",
    content: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)).toString("base64"),
  };
}
