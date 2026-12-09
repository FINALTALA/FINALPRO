import Footer from "@/components/Footer";
import SearchScreen from "@/components/search/SearchScreen";

// «تجربة البحث النصي وشاشة البحث الكبيرة»: the shopper's search screen.
// /discovery and the /women /men /kids listings stay as they are.
export default function SearchPage() {
  return (
    <>
      <SearchScreen />
      <Footer />
    </>
  );
}
