cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.196"
  sha256 arm:   "434adb389cc8d471cf6405f5793946320662c822bca47f72ab7ddf7f7a5d7ac3",
         intel: "f943d57c32229c5ec24c6531d7565b7f662251998e126d3a23daf060b967e576"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
