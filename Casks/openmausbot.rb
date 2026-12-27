cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.222"
  sha256 arm:   "2151a63a4f6d6a7885e29ca90376f8fc3bd7cad8f6f6b59de96e4768ea123f05",
         intel: "dde71d13598a432a617a0b22c8e456d9f2479a0779eec9fa72436fe11fad9694"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
