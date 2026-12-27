import Darwin
import Foundation

/// One host-confirmed directory. Keep both descriptors open until the system
/// Trash receipt has been checked. Never try a permanent removal on failure.
struct ProjectTrash: Decodable {
    enum Failure: Int32, Error { case changed = 2, failed = 3, uncertain = 4 }
    let directory, dev, ino, parentDev, parentIno: String

    private static let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC

    private func matches(_ fd: Int32, _ device: String, _ inode: String) -> Bool {
        var info = stat()
        return fstat(fd, &info) == 0 && String(info.st_dev) == device && String(info.st_ino) == inode
    }

    private func path(_ fd: Int32) -> String? {
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        guard fcntl(fd, F_GETPATH, &buffer) == 0 else { return nil }
        return String(validatingUTF8: buffer)
    }

    func move(using trash: (URL) throws -> URL?) throws {
        guard directory.hasPrefix("/"), !directory.hasSuffix("/"), !directory.utf8.contains(0),
              dev == parentDev, ino != parentIno else { throw Failure.changed }
        let parent = (directory as NSString).deletingLastPathComponent
        let name = (directory as NSString).lastPathComponent
        guard parent != "/", name != ".", name != ".." else { throw Failure.changed }
        let base = open(parent, Self.flags)
        guard base >= 0 else { throw Failure.changed }
        defer { close(base) }
        let item = openat(base, name, Self.flags)
        guard item >= 0 else { throw Failure.changed }
        defer { close(item) }

        // Validate again through the parent's directory descriptor, without
        // following aliases at any level. A replacement must not be trashed.
        func unchanged() -> Bool {
            guard matches(base, parentDev, parentIno), matches(item, dev, ino),
                  path(base) == parent, path(item) == directory else { return false }
            let current = openat(base, name, Self.flags)
            guard current >= 0 else { return false }
            defer { close(current) }
            return matches(current, dev, ino)
        }
        let source = URL(fileURLWithPath: directory, isDirectory: true)
        guard unchanged() else { throw Failure.changed }
        let receipt: URL?
        do {
            receipt = try trash(source)
        } catch {
            throw unchanged() ? Failure.failed : Failure.uncertain
        }
        // F_GETPATH follows the open inode across a rename without enumerating
        // the user's Trash or assuming the system kept the original basename.
        var info = stat()
        guard let receipt, receipt.isFileURL, receipt.path != directory,
              path(item) == receipt.path, path(base) == parent,
              fstatat(base, name, &info, AT_SYMLINK_NOFOLLOW) == -1, errno == ENOENT
        else { throw Failure.uncertain }
    }
}

#if !PROJECT_TRASH_TEST
@main
enum ProjectTrashMain {
    static func main() {
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            let target = try JSONDecoder().decode(ProjectTrash.self, from: input)
            try target.move { url in
                var result: NSURL?
                try FileManager.default.trashItem(at: url, resultingItemURL: &result)
                return result as URL?
            }
            FileHandle.standardOutput.write(Data("TRASHED\n".utf8))
        } catch let failure as ProjectTrash.Failure {
            exit(failure.rawValue)
        } catch {
            exit(ProjectTrash.Failure.changed.rawValue)
        }
    }
}
#endif
