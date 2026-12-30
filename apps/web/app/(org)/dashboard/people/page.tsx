import type { Metadata } from "next";
import { PeopleClient } from "./PeopleClient";

export const metadata: Metadata = {
	title: "People — Cap",
};

export default function PeoplePage() {
	return <PeopleClient />;
}
