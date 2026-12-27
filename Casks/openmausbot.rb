cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.223"
  sha256 arm:   "7257fc2bd51a6a5101adf04b2d010edd5386034e81a79ff1d0437c31cf83953a",
         intel: "e5ce69457d814b1e9ffc964d8e684da2fcd27ceee87dcb4bdebf6200e889fa8e"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
