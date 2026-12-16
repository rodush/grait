import { projectBindingRepository } from "./naming.mjs";

/** Largest Project number that GitHub's GraphQL `Int` accepts. */
const MAX_PROJECT_NUMBER = 2147483647;

/**
 * Checks whether a value is a valid GitHub Project number.
 * @param {string|number|undefined|null} number - Candidate Project number.
 * @returns {boolean} Whether the number is a positive supported integer without leading zeros.
 */
export const isProjectNumber = (number) =>
  /^[1-9]\d*$/.test(number ?? "") && Number(number) <= MAX_PROJECT_NUMBER;

export class Project {
  /**
   * Creates a client for the Project and its configured Status options.
   * @param {GitHub} api GitHub GraphQL client.
   * @param {string} id Project V2 node ID.
   * @param {Object.<string, string>} statuses Workflow status keys mapped to GitHub Project option names.
   * @returns {Project} Project client with an empty item cache.
   */
  constructor(api, id, statuses) {
    this.api = api;
    this.id = id;
    this.statuses = statuses;
    this.items = [];
  }

  /**
   * Loads the Project's controller, Status field, and all items.
   * @returns {Promise<Project>} The populated Project client.
   */
  async load() {
    const { node } = await this.api.graphql(
      `query($id: ID!) {
      node(id: $id) { ... on ProjectV2 {
        id title shortDescription
        fields(first: 100) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
      } }
    }`,
      { id: this.id },
    );
    if (!node) throw new Error("Configured project is inaccessible");
    this.controller = projectBindingRepository(node.shortDescription);
    this.field = node.fields.nodes.find((field) => field.name === "Status");
    if (
      !this.field ||
      Object.values(this.statuses).some(
        (name) => !this.field.options.some((option) => option.name === name),
      )
    )
      throw new Error("Project is missing the configured Status options");
    let cursor = null;
    this.items = [];
    do {
      const { node: project } = await this.api.graphql(
        `query($id: ID!, $cursor: String) {
        node(id: $id) { ... on ProjectV2 {
          items(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes {
            id isArchived
            fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
            content {
              __typename
              ... on Issue { id number title body state stateReason repository { nameWithOwner } }
              ... on DraftIssue { id title }
            }
          } }
        } }
      }`,
        { id: this.id, cursor },
      );
      if (!project) throw new Error("Project became inaccessible while reading items");
      this.items.push(
        ...project.items.nodes.map((item) => ({
          ...item,
          status: item.fieldValueByName?.name,
        })),
      );
      cursor = project.items.pageInfo.hasNextPage ? project.items.pageInfo.endCursor : null;
    } while (cursor);
    return this;
  }

  /**
   * Finds the active Project item for the specified issue.
   * @param {string} repo Repository name in owner/name form.
   * @param {number} number Issue number.
   * @returns {object|undefined} Matching Project item, if present.
   */
  find(repo, number) {
    return this.items.find(
      (item) =>
        !item.isArchived &&
        item.content?.__typename === "Issue" &&
        item.content.repository.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
        item.content.number === number,
    );
  }

  /**
   * Finds or adds an issue to the Project, assigning Backlog to a new item.
   * @param {{number: number, node_id: string}} issue GitHub issue with its number and GraphQL node ID.
   * @param {string} repo Repository name in owner/name form.
   * @returns {Promise<object>} Existing or newly added Project item.
   */
  async add(issue, repo) {
    const existing = this.find(repo, issue.number);
    if (existing) return existing;
    const data = await this.api.graphql(
      `mutation($project: ID!, $content: ID!) {
      addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
    }`,
      { project: this.id, content: issue.node_id },
    );
    const item = {
      id: data.addProjectV2ItemById.item.id,
      isArchived: false,
      content: { __typename: "Issue", ...issue, repository: { nameWithOwner: repo } },
    };
    this.items.push(item);
    await this.move(item, this.statuses.backlog);
    return item;
  }

  /**
   * Sets the issue's Project Status and updates the cached item.
   * @param {{id: string, status: string=}} item Project item to move.
   * @param {string} status Configured Status option name.
   * @returns {Promise<void>} Resolves after any needed status update.
   */
  async move(item, status) {
    if (item.status === status) return;
    const option = this.field.options.find((entry) => entry.name === status);
    if (!option) throw new Error(`Unknown project status ${status}`);
    await this.api.graphql(
      `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
      updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
    }`,
      { project: this.id, item: item.id, field: this.field.id, option: option.id },
    );
    item.status = status;
  }
}
