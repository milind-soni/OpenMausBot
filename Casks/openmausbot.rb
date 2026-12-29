cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.225"
  sha256 arm:   "7490033e97d75112d36964b5c85f18e7628ad0733ed0fc93d961be6fa06063f9",
         intel: "ac88f29f223c563fe5d1cd0c719484334f9ffabebcdc92dc0fe1b8ede9ec4938"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
