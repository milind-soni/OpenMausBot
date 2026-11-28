cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.186"
  sha256 arm:   "e6cdee8a2116bc768e098503994e8f1bdd7ab2e1fe604c1ce8f7adfd0cf548a3",
         intel: "86808b2fe2d7bfe9f8e2f962837adda9fabff465e04766fad18fcb26669300a4"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
