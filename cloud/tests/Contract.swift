import Foundation

// Compile alongside the real ArtideckKit sources. Decode HTTP responses from
// the test Worker with the same models and CloudClient used by the app.
@main
struct Contract {
  static func main() async throws {
    let args = CommandLine.arguments
    let origin = URL(string: args[1])!
    precondition(origin.host() == "127.0.0.1")
    let client = CloudClient(origin: origin) { args[2] }
    try await client.checkSignIn()
    let spaces = try await client.spaces()
    let items = try await client.library(space: spaces[0].id)
    let link = items[0].link!
    let artifact = try await client.artifact(link)
    precondition(artifact.owner && artifact.type == .document && artifact.published)
    let ref = try await client.ref(link.id)
    precondition(ref.title == "Test")
    let thread = try await client.postComment(.create(blockId: "one", quote: "a", text: "hello"), on: link)
    let msg = try await client.postComment(.reply(threadId: thread, text: "reply"), on: link)
    let comments = try await client.comments(link)
    precondition(comments.canRemove && comments.threads.last?.messages.last?.id == msg)
    try await client.removeComment(link, threadId: thread, messageId: msg)
    let changed = try await client.comments(link)
    precondition(changed.threads.last?.messages.last?.deleted == true)
  }
}
