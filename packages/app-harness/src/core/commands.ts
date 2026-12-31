import type { ProjectPort } from './project/component.js'
import type { RunPort } from './run/component.js'
import type { SessionPort } from './session/port.js'

/** The API supplies live lookups. HTTP supplies the dependency snapshot of one request. */
export function forwardCommands(projects: () => ProjectPort, sessions: () => SessionPort, runs: () => RunPort) {
  return {
    openDirectoryBrowse: (...args) => projects().openDirectoryBrowse(...args),
    readDirectoryPage: (...args) => projects().readDirectoryPage(...args),
    createDirectory: (...args) => projects().createDirectory(...args),
    closeDirectoryBrowse: (...args) => projects().closeDirectoryBrowse(...args),
    onDirectoryBrowseRetired: (...args) => projects().onDirectoryBrowseRetired(...args),
    listProjectWorkspaces: (...args) => projects().listProjectWorkspaces(...args),
    addProjectWorkspace: (...args) => projects().addProjectWorkspace(...args),
    renameProjectWorkspace: (...args) => projects().renameProjectWorkspace(...args),
    removeProjectWorkspace: (...args) => projects().removeProjectWorkspace(...args),
    openProject: (...args) => projects().openProject(...args),
    listProjects: (...args) => projects().listProjects(...args),

    getAgentTools: (...args) => sessions().getAgentTools(...args),
    setAgentTools: (...args) => sessions().setAgentTools(...args),
    getSessionDefaults: (...args) => sessions().getSessionDefaults(...args),
    getSession: (...args) => sessions().getSession(...args),
    archiveSession: (...args) => sessions().archiveSession(...args),
    restoreSession: (...args) => sessions().restoreSession(...args),
    listArchivedSessions: (...args) => sessions().listArchivedSessions(...args),
    listSessions: (...args) => sessions().listSessions(...args),
    getNode: (...args) => sessions().getNode(...args),
    getNodePath: (...args) => sessions().getNodePath(...args),
    listNodes: (...args) => sessions().listNodes(...args),
    getRunByKey: (...args) => sessions().getRunByKey(...args),
    openProjectFileTree: (...args) => sessions().openProjectFileTree(...args),
    readProjectFileTreePage: (...args) => sessions().readProjectFileTreePage(...args),
    closeProjectFileTree: (...args) => sessions().closeProjectFileTree(...args),
    onProjectFileTreeRetired: (...args) => sessions().onProjectFileTreeRetired(...args),
    searchProjectFiles: (...args) => sessions().searchProjectFiles(...args),
    previewProjectFile: (...args) => sessions().previewProjectFile(...args),
    readPreviewAsset: (...args) => sessions().readPreviewAsset(...args),
    prepareProjectFiles: (...args) => sessions().prepareProjectFiles(...args),
    getFileSnapshot: (...args) => sessions().getFileSnapshot(...args),
    renewProjectFiles: (...args) => sessions().renewProjectFiles(...args),
    importImage: (...args) => sessions().importImage(...args),
    getImage: (...args) => sessions().getImage(...args),
    renewImages: (...args) => sessions().renewImages(...args),
    getRun: (...args) => sessions().getRun(...args),
    listRuns: (...args) => sessions().listRuns(...args),
    listRunSummaries: (...args) => sessions().listRunSummaries(...args),
    getRunEnvironmentAccess: (...args) => sessions().getRunEnvironmentAccess(...args),
    getRunEvents: (...args) => sessions().getRunEvents(...args),
    getContextCompaction: (...args) => sessions().getContextCompaction(...args),

    waitRun: (...args) => runs().waitRun(...args),
    submitInbox: (...args) => runs().submitInbox(...args),
    getInbox: (...args) => runs().getInbox(...args),
    findInboxMessage: (...args) => runs().findInboxMessage(...args),
    updateInbox: (...args) => runs().updateInbox(...args),
    startRun: (...args) => runs().startRun(...args),
    cancelRun: (...args) => runs().cancelRun(...args),
    answerQuestion: (...args) => runs().answerQuestion(...args),
  } satisfies Partial<ProjectPort & SessionPort & RunPort>
}

export type ForwardedCommands = ReturnType<typeof forwardCommands>
