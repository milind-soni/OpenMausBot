cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.224"
  sha256 arm:   "3b56af607d577e7e1f187a126e82fb01f09bab1d142268c3ce5458ea43e25ed4",
         intel: "65b34e5a5619d06e9c305a162a66cfc507c4ffb8e0b1c8a2da852ea180739631"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
